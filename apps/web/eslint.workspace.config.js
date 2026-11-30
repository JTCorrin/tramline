import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';

/**
 * Shared ESLint config for TypeScript workspaces outside `apps/web`
 * (`apps/agent` and `packages/*`). Lives under `apps/web` so it resolves
 * ESLint plugins from the existing workspace installation without duplicating
 * dependencies across every package.
 */
export default defineConfig(
	{ ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**'] },
	js.configs.recommended,
	ts.configs.recommended,
	prettier,
	{
		languageOptions: { globals: { ...globals.node } },
		rules: {
			// Handled more accurately by TypeScript itself.
			'no-undef': 'off',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{ argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
			]
		}
	}
);
