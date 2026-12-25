import type { BuildReport, ScanMode, ScanResult } from '@tramline/contracts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { RAILPACK, TRIVY } from '../pins';
import type { ContainerRuntime } from '../runtime';
import {
	blockedMessage,
	describe,
	scanError,
	SCANNER,
	summarise,
	type TrivyReport
} from '../scanner';

/** Keep this many built images per service so recent rollbacks don't need a rebuild. */
export const KEEP_IMAGES = 3;

/** A disk this full is under pressure: caches are cut right down. */
export const DISK_PRESSURE = 0.85;

/**
 * How much BuildKit cache a node keeps after a build: a tenth of its disk,
 * between 1 and 10 GB, or just 512 MB when the disk is under pressure. The
 * cache otherwise grows with every build, without limit.
 */
export function cacheBudgetMb(disk: { usedMb: number; totalMb: number } | null) {
	if (!disk || !disk.totalMb) return 2_048;
	if (disk.usedMb / disk.totalMb >= DISK_PRESSURE) return 512;
	return Math.min(10_240, Math.max(1_024, Math.round(disk.totalMb / 10)));
}

export const HOME = '/home/user';
export const WORK = `${HOME}/work`;
export const BUILDKIT_STATE = `${HOME}/.local/share/buildkit`;
/**
 * Railpack, Trivy and Trivy's vulnerability database live on the cache
 * volume (owned by the unprivileged builder user), installed once per
 * version. Build steps run in BuildKit's process sandbox, so they can't
 * reach them.
 */
export const TOOLS = `${BUILDKIT_STATE}/tools`;
export const RAILPACK_PATH = `${TOOLS}/railpack-${RAILPACK.version}`;
export const TRIVY_PATH = `${TOOLS}/trivy-${TRIVY.version}`;
export const TRIVY_CACHE = `${BUILDKIT_STATE}/trivy-cache`;

/** Each build or scan gets a fresh builder of its own, removed afterwards. */
export const jobContainerName = (deploymentId: string) => `tl-build-${deploymentId}`;
/** BuildKit's cache, one per organization so one can't poison another's builds. */
export const cacheVolume = (nodeId: string, scope: string) =>
	`tramline-buildkit-${nodeId}-${scope.replace(/[^\w-]/g, '')}`;
/** Registry images are scanned without running anyone's code; they share one volume. */
export const SCAN_SCOPE = 'scans';

/**
 * The most memory a build may use (`TRAMLINE_BUILD_MEMORY_MB` changes it),
 * and how many processes.
 */
export const BUILD_MEMORY_MB = 4096;
export const BUILD_PIDS = 4096;
/** A build is never limited below this, so a crowded node still gets a chance to build. */
export const BUILD_MEMORY_MIN_MB = 512;
/** Of the memory free when a build starts, this much is left for everything else. */
export const BUILD_SPARE_MB = 256;

/**
 * The memory limit a build runs with: the control plane's plan (what the
 * node has left once its services have their share), within the ceiling,
 * and within what's actually free when it starts, since services with no
 * memory limit reserve nothing but still use memory. A build over its limit
 * is killed by itself, instead of the kernel's OOM killer picking something
 * else on the node, or the node grinding to a halt.
 */
export function buildMemoryLimit(options: {
	planned?: number | null;
	ceiling?: number;
	freeMb?: number | null;
}) {
	let limit = Math.min(options.ceiling ?? BUILD_MEMORY_MB, options.planned ?? Infinity);
	if (options.freeMb != null) limit = Math.min(limit, options.freeMb - BUILD_SPARE_MB);
	return Math.max(BUILD_MEMORY_MIN_MB, Math.floor(limit));
}

/** Output that means a build step was killed for its memory, or ran short of it. */
const OUT_OF_MEMORY =
	/exit code: 137|signal: killed|^Killed\b|out of memory|JavaScript heap out of memory|ENOMEM|Cannot allocate memory/i;

/** Whether a failed build ran out of memory, by its last lines of output. */
export const ranOutOfMemory = (lines: string[]) => lines.some((line) => OUT_OF_MEMORY.test(line));

/** What a build that ran out of memory reports, in place of a generic failure. */
export const outOfMemoryError = (limitMb: number) =>
	`The build ran out of memory: it had ${limitMb} MB on this node. ` +
	'Build on a node with more memory free, or make the build use less ' +
	'(for Node, e.g. NODE_OPTIONS=--max-old-space-size=1024).';
/** Maximum Trivy JSON report buffered in memory. */
export const MAX_SCAN_JSON_BYTES = 50 * 1024 * 1024;
export const MAX_DB_UPDATE_LINES = 100;

/**
 * A build's variables under names of Tramline's own, for the environment of
 * the builder's tools. Under their own names, a service's variables would
 * configure those tools: `BUILDKIT_HOST` picks who builds the image, and
 * `PATH` which program `buildctl` is.
 */
export function secretEnvironment(secrets: Record<string, string>) {
	const names = Object.keys(secrets).map((key, i) => [key, `TRAMLINE_SECRET_${i}`] as const);
	return {
		/** Each variable's key, and the name its value goes by. */
		names,
		env: Object.fromEntries(names.map(([key, name]) => [name, secrets[key]!]))
	};
}

/** A signal that never aborts, for callers without a deadline. */
export const NEVER = new AbortController().signal;

export function makeReport(
	deploymentId: string,
	state: BuildReport['state'],
	extra: Partial<BuildReport> = {}
): BuildReport {
	return {
		deploymentId,
		state,
		image: null,
		commit: null,
		error: null,
		scan: null,
		...extra
	};
}

/** A job that was cancelled failed for that reason, whatever step it was on. */
export const cancelled = (report: BuildReport, signal: AbortSignal): BuildReport =>
	signal.aborted
		? { ...report, state: 'failed', image: null, error: failure(null, signal) }
		: report;

/** Why a job ended early: the cancellation's reason when it was stopped. */
export function failure(error: unknown, signal: AbortSignal) {
	if (signal.aborted) {
		const reason = signal.reason;
		return reason instanceof Error ? reason.message : 'Cancelled';
	}
	return error instanceof Error ? error.message : String(error);
}

/** Whether a scan stops the image from running: always when blocked, and in block mode when the scan failed. */
export const refused = (scan: ScanResult, mode: ScanMode) =>
	scan.outcome === 'blocked' || (mode === 'block' && scan.outcome === 'error');

export const refusal = (scan: ScanResult) =>
	scan.outcome === 'blocked'
		? blockedMessage(scan)
		: `Blocked: the image could not be scanned (${scan.error})`;

/** Clones one ref shallowly into $DIR and prints the commit. Inputs arrive as env vars, never interpolated. */
export const CLONE_SCRIPT = [
	'set -e',
	'git init -q -- "$DIR"',
	'cd -- "$DIR"',
	'git remote add origin -- "$REPO"',
	'git fetch -q --depth 1 origin -- "$REF"',
	'git checkout -q FETCH_HEAD',
	'git rev-parse HEAD'
].join('\n');

/**
 * Invokes `railpack prepare` reading secret values from the container environment so
 * Docker's exec command line never carries secret values. Each key is given as
 * `KEY=VARIABLE`, the environment variable its value is in.
 */
export const RAILPACK_PREPARE_SCRIPT = [
	'set -e',
	'bin="$1"; shift',
	'keys="$1"; shift',
	'for k in $keys; do',
	'  eval "v=\\${${k#*=}}"',
	'  set -- "$@" --env "${k%%=*}=$v"',
	'done',
	'exec "$bin" "$@"'
].join('\n');

/** Git config for a token, passed through the environment so it never appears in a URL or argument. */
export function gitAuth(repo: string, token: string | null): Record<string, string> {
	const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
	if (!token) return env;
	// an installation token is GitHub's; it is never sent anywhere else
	const origin = new URL(repo).origin;
	if (origin !== 'https://github.com') return env;
	const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
	return {
		...env,
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`
	};
}

/**
 * A root directory relative to the repository. Normalising it as an absolute
 * path resolves any `..` at the root, so it can never point outside the clone.
 */
export function safeSubdirectory(rootDirectory: string) {
	return path.posix.normalize(`/${rootDirectory}`).slice(1);
}

/** Changes when any secret's value changes, so cached steps that used it rebuild. */
export const secretsHash = (secrets: Record<string, string>) =>
	createHash('sha256')
		.update(JSON.stringify(Object.entries(secrets).sort(([a], [b]) => a.localeCompare(b))))
		.digest('hex')
		.slice(0, 16);

/** Runs Trivy on an image (a tarball or a registry reference) and summarises its report. */
export async function runTrivyScan(
	runtime: ContainerRuntime,
	name: string,
	target: string[],
	mode: ScanMode,
	work: string,
	say: (line: string) => void
): Promise<ScanResult> {
	say(`Scanning for vulnerabilities with ${SCANNER}`);
	const output = `${work}/scan.json`;
	const code = await runtime.execStream(
		name,
		[
			TRIVY_PATH,
			'image',
			'--scanners',
			'vuln',
			'--format',
			'json',
			'--output',
			output,
			'--cache-dir',
			TRIVY_CACHE,
			'--timeout',
			'15m',
			'--skip-version-check',
			// the layer cache is a locked file; keeping it in memory lets scans run side by side
			'--cache-backend',
			'memory',
			...target
		],
		{
			env: { TRIVY_NO_PROGRESS: 'true', TRIVY_DISABLE_VEX_NOTICE: 'true' },
			onLine: (_, line) => say(line)
		}
	);
	let scan: ScanResult;
	if (code !== 0) {
		scan = scanError(`Trivy exited with code ${code}; see the build log`);
	} else {
		const json = new PassThrough();
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		json.on('data', (chunk: Buffer) => {
			totalBytes += chunk.length;
			if (totalBytes <= MAX_SCAN_JSON_BYTES) chunks.push(chunk);
			else truncated = true;
		});
		await runtime.execStream(name, ['cat', output], { onLine: () => {}, stdout: json });
		if (truncated) {
			scan = scanError('Trivy report exceeded the maximum size limit');
		} else {
			try {
				scan = summarise(JSON.parse(Buffer.concat(chunks).toString()) as TrivyReport, mode);
			} catch {
				scan = scanError('Trivy wrote an unreadable report');
			}
		}
	}
	say(describe(scan));
	for (const finding of scan.findings.filter((f) => f.severity === 'critical').slice(0, 10)) {
		say(
			`  ${finding.id} in ${finding.package} ${finding.installed}${finding.fixed ? ` (fixed in ${finding.fixed})` : ''}`
		);
	}
	return scan;
}
