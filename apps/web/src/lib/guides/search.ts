import type { GuideSummary } from '@tramline/contracts';

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Words that say nothing about the topic: "how do I set up a …". */
const FILLER = new Set(words('a an and the my to do i how can with for of in on it is set up get'));

/**
 * The guides that match what someone typed, best first. Every word that means
 * something has to start a word of the guide's title, keywords or summary.
 */
export function searchGuides(guides: GuideSummary[], query: string): GuideSummary[] {
	const typed = words(query);
	const terms = typed.filter((word) => !FILLER.has(word));
	if (!terms.length) return [];
	return guides
		.map((guide) => {
			const fields = [
				{ weight: 3, words: words(guide.title) },
				{ weight: 2, words: [...guide.keywords, guide.topic].flatMap(words) },
				{ weight: 1, words: words(guide.summary) }
			];
			const scores = terms.map((term) =>
				Math.max(
					0,
					...fields.map((field) =>
						field.words.some((word) => word.startsWith(term)) ? field.weight : 0
					)
				)
			);
			return { guide, score: scores.includes(0) ? 0 : scores.reduce((a, b) => a + b, 0) };
		})
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score)
		.map(({ guide }) => guide);
}
