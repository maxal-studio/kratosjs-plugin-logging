import { expect, it, vi } from 'vitest';

// `@mikro-orm/migrations` is an optional peer: an app that does not run migrations lacks it.
vi.mock('@mikro-orm/migrations', () => {
	throw new Error("Cannot find package '@mikro-orm/migrations'");
});

it('loads without @mikro-orm/migrations', async () => {
	const plugin = await import('../src/index');
	expect(Object.keys(plugin).length).toBeGreaterThan(0);
});
