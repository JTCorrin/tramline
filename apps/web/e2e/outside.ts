import { execFileSync } from 'node:child_process';

/**
 * A client that isn't on this machine, as far as its network is concerned:
 * Docker treats connections from the host itself, or from its own networks,
 * differently from outside ones.
 */
export const HOST = '198.51.100.1';
export const CLIENT = '198.51.100.2';

export const sudo = (...args: string[]) =>
	execFileSync('sudo', ['-n', ...args], { encoding: 'utf8' });

export function addOutsideClient() {
	sudo('ip', 'netns', 'add', 'tl-client');
	sudo('ip', 'link', 'add', 'tl-out', 'type', 'veth', 'peer', 'name', 'tl-in');
	sudo('ip', 'link', 'set', 'tl-in', 'netns', 'tl-client');
	sudo('ip', 'addr', 'add', `${HOST}/24`, 'dev', 'tl-out');
	sudo('ip', 'link', 'set', 'tl-out', 'up');
	sudo('ip', '-n', 'tl-client', 'addr', 'add', `${CLIENT}/24`, 'dev', 'tl-in');
	sudo('ip', '-n', 'tl-client', 'link', 'set', 'tl-in', 'up');
}

/** Its end of the pair goes with it. */
export const removeOutsideClient = () => sudo('ip', 'netns', 'del', 'tl-client');

/** What a web server answers the outside client on this port, or '' when nothing does. */
export function fromOutside(port: number) {
	try {
		return sudo(
			...['ip', 'netns', 'exec', 'tl-client'],
			...['curl', '-s', '-m', '4', `http://${HOST}:${port}/`]
		);
	} catch {
		return '';
	}
}
