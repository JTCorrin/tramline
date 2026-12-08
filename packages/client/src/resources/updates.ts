import type { InstallUpdate, UpdateStatus } from '@tramline/contracts';
import type { Http } from '../http';

export const updates = (http: Http) => ({
	/** The version running, the latest release, and how the latest update went. */
	status: () => http.get<UpdateStatus>('/updates'),
	/** Asks GitHub for the latest release now. */
	check: () => http.post<UpdateStatus>('/updates/check', {}),
	/** Updates Tramline to the latest release (install admins). */
	install: (input: InstallUpdate) => http.post<UpdateStatus>('/updates', input)
});
