import type { GuideAction, GuideStep, UpdateGuide } from '@tramline/contracts';
import { AppError, notFound } from '../api/errors';

export type Text<Facts> = string | ((facts: Facts) => string);

/** A step of a guide, checked against facts about what the guide's canvas shows. */
export interface StepDefinition<Facts> {
	id: string;
	title: string;
	/** Plain text, with `**bold**` and `` `code` ``. */
	body: Text<Facts>;
	/** Whether it's done. Without one, people tick it themselves. */
	done?: (facts: Facts) => boolean;
	/** `done` only notices it later, by what it's for, so people can tick it too. */
	tickable?: boolean;
	/** It can be skipped. */
	optional?: boolean;
	action?: GuideAction;
}

export const say = <Facts>(text: Text<Facts>, facts: Facts) =>
	typeof text === 'string' ? text : text(facts);

const automatic = <Facts>(step: StepDefinition<Facts>) => !!step.done && !step.tickable;

export function toSteps<Facts>(
	steps: StepDefinition<Facts>[],
	facts: Facts,
	ticked: string[]
): GuideStep[] {
	return steps.map((step) => {
		const byHand = ticked.includes(step.id);
		const done = !!step.done?.(facts);
		return {
			id: step.id,
			title: step.title,
			body: say(step.body, facts),
			done: byHand || done,
			automatic: automatic(step),
			optional: !!step.optional,
			ticked: byHand,
			action: step.action ?? null
		};
	});
}

/** The steps ticked by hand, after someone ticks or unticks one. */
export function tick<Facts>(
	steps: StepDefinition<Facts>[],
	ticked: string[],
	change: NonNullable<UpdateGuide['step']>
) {
	const step = steps.find((s) => s.id === change.id);
	if (!step) throw notFound('Step');
	if (automatic(step) && !step.optional)
		throw new AppError('bad_request', 'Tramline ticks this step itself, once it’s done');
	const others = ticked.filter((id) => id !== step.id);
	return change.ticked ? [...others, step.id] : others;
}
