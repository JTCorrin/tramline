import { defineConfig } from 'vite';

/**
 * Bundles the restore command into `build/restore.js`, so the image has it:
 * `node server.js restore`. Runs after the app's own build, into its folder.
 */
export default defineConfig({
	publicDir: false,
	build: {
		ssr: 'scripts/restore-control-plane.ts',
		outDir: 'build',
		emptyOutDir: false,
		target: 'node24',
		rolldownOptions: { output: { entryFileNames: 'restore.js' } }
	}
});
