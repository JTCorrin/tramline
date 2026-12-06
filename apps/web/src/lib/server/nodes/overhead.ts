/**
 * Some of a machine's memory goes to the system, Docker, the agent, its
 * ingress and the mesh, whatever runs on it: about 250 MB on a fresh
 * Ubuntu machine. A tenth of a large machine covers that and more; on the
 * smallest budget sizes (512 MB to 1 GB) a tenth wouldn't, so at least this
 * much is kept back.
 */
export const SYSTEM_MEMORY_MB = 256;

/**
 * The memory a machine of `memoryMb` leaves for services, which a new
 * machine (a size in the price comparison, a pool's next machine) is judged
 * by. A tenth is kept back, and never less than `SYSTEM_MEMORY_MB`.
 */
export function usableMemoryMb(memoryMb: number) {
	return Math.max(0, memoryMb - Math.max(SYSTEM_MEMORY_MB, Math.ceil(memoryMb * 0.1)));
}
