import {
	PINNED_IMAGE,
	RELEASE_VERSION,
	ReleaseManifest,
	type ReleaseInfo
} from '@tramline/contracts';

/** The latest release, and the images it pins. */
export interface LatestRelease {
	info: ReleaseInfo;
	images: { web: string; agent: string };
}

const TIMEOUT_MS = 15_000;
const MAX_NOTES = 20_000;
const MANIFEST = 'tramline-release.json';

/**
 * Orders two release versions as semver does: by major, minor and patch,
 * then a pre-release (`0.2.0-rc.1`) before the release itself.
 */
export function compareVersions(a: string, b: string): number {
	const parse = (v: string) => {
		const [core, pre] = v.split(/-(.*)/s, 2);
		return { nums: core!.split('.').map(Number), pre: pre ? pre.split('.') : [] };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < 3; i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d) return Math.sign(d);
	}
	if (!x.pre.length || !y.pre.length) return Number(!x.pre.length) - Number(!y.pre.length);
	for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
		const p = x.pre[i];
		const q = y.pre[i];
		if (p === undefined) return -1;
		if (q === undefined) return 1;
		const pn = /^\d+$/.test(p);
		const qn = /^\d+$/.test(q);
		if (pn && qn && Number(p) !== Number(q)) return Math.sign(Number(p) - Number(q));
		if (pn !== qn) return pn ? -1 : 1;
		if (p !== q) return p < q ? -1 : 1;
	}
	return 0;
}

export const isRelease = (version: string) => RELEASE_VERSION.safeParse(version).success;

/**
 * Asks GitHub for `repo`'s latest release (pre-releases never are), and reads
 * the images it pins from its `tramline-release.json`. Throws, in words a
 * person can act on, when there's no release or it isn't one Tramline can
 * update to.
 */
export async function latestRelease(
	repo: string,
	{ version, fetch: fetchImpl = fetch }: { version: string; fetch?: typeof fetch }
): Promise<LatestRelease> {
	const headers = {
		accept: 'application/vnd.github+json',
		'x-github-api-version': '2022-11-28',
		'user-agent': `tramline/${version}`
	};
	const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
		headers,
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	if (res.status === 404) throw new Error(`${repo} has no releases yet`);
	if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo}'s latest release`);
	const release = (await res.json()) as {
		tag_name?: string;
		name?: string | null;
		html_url?: string;
		published_at?: string | null;
		body?: string | null;
		assets?: { name?: string; browser_download_url?: string }[];
	};
	const tagVersion = String(release.tag_name ?? '').replace(/^v/, '');
	if (!isRelease(tagVersion)) {
		throw new Error(`The latest release's tag (${release.tag_name}) isn't a version`);
	}
	const asset = release.assets?.find((a) => a.name === MANIFEST)?.browser_download_url;
	if (!asset || !asset.startsWith(`https://github.com/${repo}/releases/download/`)) {
		throw new Error(`Release ${tagVersion} has no ${MANIFEST}, so Tramline can't update to it`);
	}
	const manifestRes = await fetchImpl(asset, {
		headers: { 'user-agent': headers['user-agent'] },
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	if (!manifestRes.ok) {
		throw new Error(`Downloading ${MANIFEST} for ${tagVersion} failed (${manifestRes.status})`);
	}
	const manifest = ReleaseManifest.safeParse(await manifestRes.json().catch(() => null));
	if (!manifest.success || manifest.data.version !== tagVersion) {
		throw new Error(`Release ${tagVersion}'s ${MANIFEST} isn't one Tramline can read`);
	}
	// the images must be this repository's own, on GitHub's registry, pinned by digest
	const registry = `ghcr.io/${repo.split('/')[0]!.toLowerCase()}/`;
	for (const image of [manifest.data.images.web, manifest.data.images.agent]) {
		if (!PINNED_IMAGE.safeParse(image).success || !image.startsWith(registry)) {
			throw new Error(`Release ${tagVersion} names an image Tramline won't run: ${image}`);
		}
	}
	return {
		info: {
			version: tagVersion,
			name: release.name || `Tramline ${tagVersion}`,
			url: release.html_url ?? `https://github.com/${repo}/releases/tag/v${tagVersion}`,
			publishedAt: release.published_at ?? null,
			notes: (release.body ?? '').slice(0, MAX_NOTES)
		},
		images: manifest.data.images
	};
}
