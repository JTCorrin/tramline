/**
 * Containers kept stopped while something works on their volume, by who asked:
 * a restore and a copy to another node can want the same one, and it only
 * starts again once neither does.
 */
export class Holds {
	readonly #by = new Map<string, readonly string[]>();

	hold(owner: string, names: readonly string[]) {
		if (names.length) this.#by.set(owner, names);
	}

	/** Lets go of what `owner` held; false when that was nothing. */
	release(owner: string) {
		return this.#by.delete(owner);
	}

	has(name: string) {
		return [...this.#by.values()].some((names) => names.includes(name));
	}

	get size() {
		return new Set([...this.#by.values()].flat()).size;
	}
}
