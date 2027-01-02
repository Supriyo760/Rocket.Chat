import { renderHook } from '@testing-library/react';

import { Presence } from '../../../../lib/presence';
import { sdk } from '../../../../lib/SDKClient';
import { useUsersNameChanged } from './useUsersNameChanged';

const mockMessagesUpdate = jest.fn();
const mockSubscriptionsUpdate = jest.fn();
const mockNotify = jest.fn();
const mockInvalidateQueries = jest.fn();

let handler: ((payload: { _id: string; name?: string; username?: string }) => void) | undefined;

jest.mock('@rocket.chat/ui-contexts', () => ({
	useStream: () => mockNotify,
}));

jest.mock('@tanstack/react-query', () => ({
	useQueryClient: () => ({
		invalidateQueries: mockInvalidateQueries,
	}),
}));

jest.mock('../../../../meteor/connection', () => ({
	subscribeRaw: jest.fn(),
}));

jest.mock('../../../../lib/SDKClient', () => ({
	sdk: {
		rest: {
			get: jest.fn(),
		},
	},
}));

jest.mock('../../../../stores', () => ({
	Messages: {
		useStore: (selector: (state: { update: typeof mockMessagesUpdate }) => unknown) => selector({ update: mockMessagesUpdate }),
	},
	Subscriptions: {
		state: {
			update: (...args: unknown[]) => mockSubscriptionsUpdate(...args),
		},
	},
}));

describe('useUsersNameChanged', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		Presence.reset();
		handler = undefined;
		mockNotify.mockImplementation((_event, cb) => {
			handler = cb;
			return jest.fn();
		});
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it('updates the cached Presence.store entry with both name and username', () => {
		Presence.store.set('u1', { _id: 'u1', username: 'admin', name: 'Admin', status: 'online' as any });
		renderHook(() => useUsersNameChanged());

		handler?.({ _id: 'u1', name: 'AdminNew', username: 'admin' });

		expect(Presence.store.get('u1')).toStrictEqual({
			_id: 'u1',
			username: 'admin',
			name: 'AdminNew',
			status: 'online',
		});
	});

	it('omits undefined username on a name-only update and preserves cached username', () => {
		const listener = jest.fn();
		Presence.store.set('u1', { _id: 'u1', username: 'admin', name: 'Admin', status: 'online' as any });
		Presence.listen('u1', listener);
		renderHook(() => useUsersNameChanged());

		handler?.({ _id: 'u1', name: 'AdminNew' });

		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener.mock.calls[0]?.[0]).toStrictEqual({
			_id: 'u1',
			username: 'admin',
			name: 'AdminNew',
			status: 'online',
		});
		expect(Presence.store.get('u1')).toStrictEqual({
			_id: 'u1',
			username: 'admin',
			name: 'AdminNew',
			status: 'online',
		});
		Presence.stop('u1', listener);
	});

	it('omits undefined name on a username-only update and preserves cached name', () => {
		const listener = jest.fn();
		Presence.store.set('u1', { _id: 'u1', username: 'admin', name: 'Admin', status: 'online' as any });
		Presence.listen('u1', listener);
		renderHook(() => useUsersNameChanged());

		handler?.({ _id: 'u1', username: 'newadmin' });

		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener.mock.calls[0]?.[0]).toStrictEqual({
			_id: 'u1',
			username: 'newadmin',
			name: 'Admin',
			status: 'online',
		});
		expect(Presence.store.get('u1')).toStrictEqual({
			_id: 'u1',
			username: 'newadmin',
			name: 'Admin',
			status: 'online',
		});
		Presence.stop('u1', listener);
	});

	it('does not insert a new entry into Presence.store when the user is neither cached nor pending', () => {
		renderHook(() => useUsersNameChanged());

		handler?.({ _id: 'u2', name: 'New User', username: 'newuser' });

		expect(Presence.store.has('u2')).toBe(false);
	});

	it('reconciles a name change received while a presence fetch is in flight', async () => {
		jest.useFakeTimers();
		let resolveFetch!: (value: { users: Array<Record<string, unknown>> }) => void;
		(sdk.rest.get as jest.Mock).mockReturnValue(
			new Promise((resolve) => {
				resolveFetch = resolve;
			}),
		);

		const listener = jest.fn();
		Presence.listen('u3', listener);
		renderHook(() => useUsersNameChanged());

		// Trigger the presence HTTP fetch so u3 is in flight.
		jest.advanceTimersByTime(500);
		await Promise.resolve();

		// Rename arrives before the in-flight response returns.
		handler?.({ _id: 'u3', name: 'Renamed', username: 'newu3' });
		expect(Presence.store.has('u3')).toBe(false);

		resolveFetch({
			users: [{ _id: 'u3', username: 'oldu3', name: 'Old', status: 'online' }],
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(Presence.store.get('u3')).toStrictEqual({
			_id: 'u3',
			username: 'newu3',
			name: 'Renamed',
			status: 'online',
		});
		Presence.stop('u3', listener);
		jest.advanceTimersByTime(5000);
	});

	it('consumes queued identity on status creation so a later REST response cannot discard or replay a stale name', async () => {
		jest.useFakeTimers();
		let resolveFetch!: (value: { users: Array<Record<string, unknown>> }) => void;
		(sdk.rest.get as jest.Mock).mockReturnValue(
			new Promise((resolve) => {
				resolveFetch = resolve;
			}),
		);

		const listener = jest.fn();
		Presence.listen('u4', listener);
		renderHook(() => useUsersNameChanged());

		jest.advanceTimersByTime(500);
		await Promise.resolve();

		// First rename arrives while the REST fetch is in flight.
		handler?.({ _id: 'u4', name: 'FirstRename', username: 'u4new' });

		// A status event creates the store entry before the REST response returns.
		Presence.notify({ _id: 'u4', status: 'online' as any });
		expect(Presence.store.get('u4')).toStrictEqual({
			_id: 'u4',
			username: 'u4new',
			name: 'FirstRename',
			status: 'online',
		});

		// Second rename arrives after the entry exists.
		handler?.({ _id: 'u4', name: 'SecondRename', username: 'u4final' });

		// REST response omits u4 (fallback path); stale first rename must not replay.
		resolveFetch({ users: [] });
		await Promise.resolve();
		await Promise.resolve();

		expect(Presence.store.get('u4')).toStrictEqual({
			_id: 'u4',
			username: 'u4final',
			name: 'SecondRename',
			status: 'offline',
		});
		Presence.stop('u4', listener);
		jest.advanceTimersByTime(5000);
	});

	it('invalidates matching users.info queries so the DM join banner refreshes', () => {
		renderHook(() => useUsersNameChanged());

		handler?.({ _id: 'u1', name: 'AdminNew', username: 'admin' });

		expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
		const [{ queryKey, predicate }] = mockInvalidateQueries.mock.calls[0];
		expect(queryKey).toStrictEqual(['users.info']);
		expect(predicate({ queryKey: ['users.info', { username: 'admin' }], state: { data: undefined } })).toBe(true);
		expect(predicate({ queryKey: ['users.info', { userId: 'u1' }], state: { data: undefined } })).toBe(true);
		expect(predicate({ queryKey: ['users.info', { username: 'oldadmin' }], state: { data: { user: { _id: 'u1' } } } })).toBe(true);
		expect(predicate({ queryKey: ['users.info', { username: 'other' }], state: { data: { user: { _id: 'u9' } } } })).toBe(false);
	});
});
