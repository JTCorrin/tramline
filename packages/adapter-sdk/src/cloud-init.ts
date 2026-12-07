/** About 45 minutes of retries, inside the join token's hour. */
export const ENROLL_ATTEMPTS = 180;
export const ENROLL_DELAY_SECONDS = 15;

/**
 * Cloud-init user data for a new machine: install Docker from the
 * distribution's packages when it's missing, then enroll with the join
 * token. Any image with cloud-init (Debian, Ubuntu, Fedora, Rocky…) works.
 * A VM with a QEMU guest agent channel (Proxmox's "QEMU Guest Agent" option)
 * also gets the agent, so its host can see its addresses and shut it down
 * cleanly; that part is best-effort and never stops enrollment.
 *
 * `publicAddress` is a shell command that prints the machine's public
 * address, e.g. from a cloud's metadata server. When it prints one, the node
 * offers `<address>:51820` as its mesh endpoint, so other nodes can reach it.
 */
const FORBIDDEN_CHARS = /[\r\n\u0085\u2028\u2029\0]/;

function assertSafeValue(name: string, value: string) {
	if (FORBIDDEN_CHARS.test(value)) {
		throw new Error(`cloudInit: ${name} cannot contain line breaks or NUL bytes`);
	}
}

export interface EnrollInstall {
	url: string;
	token: string;
	publicAddress?: string;
}

export function cloudInit(install: EnrollInstall) {
	const script = enrollScript(install);
	return [
		'#cloud-config',
		'write_files:',
		'  - path: /run/tramline-enroll.sh',
		"    permissions: '0700'",
		'    content: |',
		...script.split('\n').map((line) => `      ${line}`),
		'runcmd:',
		'  - [sh, /run/tramline-enroll.sh]',
		''
	].join('\n');
}

/**
 * The shell script inside `cloudInit`'s user data, which installs Docker and
 * enrolls the machine, for providers whose user data must be a shell script
 * rather than cloud-config (Lightsail runs it after a script of its own).
 */
export function enrollScript(install: EnrollInstall) {
	assertSafeValue('url', install.url);
	assertSafeValue('token', install.token);
	if (install.publicAddress !== undefined) assertSafeValue('publicAddress', install.publicAddress);
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(install.url);
	} catch {
		throw new Error('cloudInit: url must be a valid http(s) URL');
	}
	if (
		(parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
		parsedUrl.username ||
		parsedUrl.password
	) {
		throw new Error('cloudInit: url must use http(s) without embedded credentials');
	}

	const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
	return [
		'set -eu',
		"trap 's=$?; command -v rm >/dev/null 2>&1 && rm -f /run/tramline-install.sh || true; exit $s' EXIT",
		'if ! command -v docker >/dev/null 2>&1; then',
		'  if command -v apt-get >/dev/null 2>&1; then apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq docker.io curl',
		'  elif command -v dnf >/dev/null 2>&1; then dnf install -yq moby-engine curl || dnf install -yq docker curl',
		'  else echo "tramline: no package manager to install Docker with" >&2; exit 1; fi',
		'fi',
		'systemctl enable --now docker',
		'if [ -e /dev/virtio-ports/org.qemu.guest_agent.0 ]; then',
		'  { if ! command -v qemu-ga >/dev/null 2>&1; then',
		'    if command -v apt-get >/dev/null 2>&1; then apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq qemu-guest-agent',
		'    else dnf install -yq qemu-guest-agent; fi',
		'    fi',
		'    systemctl start qemu-guest-agent; } || echo "tramline: could not set up the QEMU guest agent" >&2',
		'fi',
		...(install.publicAddress
			? [
					`ADDRESS=$(${install.publicAddress} || true)`,
					'case "$ADDRESS" in ""|*[!0-9a-fA-F.:]*) ADDRESS="" ;; esac'
				]
			: []),
		// Tramline may not be reachable yet (a tunnel whose connector isn't
		// running, DNS still propagating), so keep trying for most of the join
		// token's hour instead of giving up after one attempt. The install
		// script removes what it made when enrolling fails, so a retry starts clean.
		'attempt=1',
		`set -- --url ${quote(install.url)} --token ${quote(install.token)}`,
		...(install.publicAddress
			? ['if [ -n "$ADDRESS" ]; then set -- "$@" --endpoint "${ADDRESS}:51820"; fi']
			: []),
		`until curl -fsSL --max-time 60 -o /run/tramline-install.sh ${quote(`${install.url}/install.sh`)} && sh /run/tramline-install.sh "$@"; do`,
		`  [ "$attempt" -lt ${ENROLL_ATTEMPTS} ] || { echo "tramline: couldn't enroll after $attempt attempts; can this machine reach Tramline?" >&2; exit 1; }`,
		`  echo "tramline: couldn't enroll yet (attempt $attempt), retrying in ${ENROLL_DELAY_SECONDS} seconds" >&2`,
		'  attempt=$((attempt + 1))',
		`  sleep ${ENROLL_DELAY_SECONDS}`,
		'done'
	].join('\n');
}
