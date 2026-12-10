import type { MachineAction } from '../db/schema';

/**
 * How long the provider may take over a restart before Tramline stops
 * waiting for it. Past this the action has most likely been cut short by
 * the control plane restarting, so it's shown as failed.
 */
export const MACHINE_WORKING_MS = 30 * 60_000;
/** How long a machine may take to come back after its provider restarted it. */
export const MACHINE_BACK_MS = 15 * 60_000;
/**
 * After a resize: some providers (Linode) move the machine to another host
 * first, which takes longer the bigger its disk.
 */
export const MACHINE_RESIZED_BACK_MS = 45 * 60_000;

const backMs = (action: MachineAction) =>
	action.kind === 'resize' ? MACHINE_RESIZED_BACK_MS : MACHINE_BACK_MS;
const noun = (action: MachineAction) => (action.kind === 'resize' ? 'resize' : 'restart');

/**
 * The action as it stands now: a `working` or `waiting` one that has taken
 * too long is `failed`, with why. Only the agent's hello or a new action
 * changes the stored row, so this is worked out when it's read.
 */
export function currentMachineAction(
	action: MachineAction | null | undefined,
	name: string,
	now = Date.now()
): MachineAction | null {
	if (!action) return null;
	if (action.state === 'working' && now - Date.parse(action.requestedAt) >= MACHINE_WORKING_MS) {
		return {
			...action,
			state: 'failed',
			error: `Tramline lost track of ${name}'s ${noun(action)}. Check the machine with its provider.`
		};
	}
	if (
		action.state === 'waiting' &&
		action.sentAt &&
		now - Date.parse(action.sentAt) >= backMs(action)
	) {
		const minutes = Math.round((now - Date.parse(action.sentAt)) / 60_000);
		return {
			...action,
			state: 'failed',
			error: `${name} hasn't come back ${minutes} minutes after its ${noun(action)}. Check the machine with its provider.`
		};
	}
	return action;
}

/**
 * The machine is restarting or changing size, so going quiet is expected: it isn't
 * reported offline, and a spot machine isn't taken for one its provider took back.
 */
export const machineBusy = (action: MachineAction | null | undefined, now = Date.now()) => {
	const current = currentMachineAction(action, '', now);
	return current?.state === 'working' || current?.state === 'waiting';
};
