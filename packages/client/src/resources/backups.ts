import type {
	Backup,
	BackupQuery,
	BackupStorage,
	CanvasBucket,
	ControlPlaneBackupStatus,
	SaveAnyBackupStorage,
	UpdateVolume,
	Volume,
	VolumeQuery
} from '@tramline/contracts';
import { seg, type Http } from '../http';

export const backups = (http: Http) => ({
	storage: () =>
		http.get<{
			storage: BackupStorage | null;
			canManage: boolean;
			/** Bucket services on canvases that backups could go to (for those who can manage). */
			buckets: CanvasBucket[];
			controlPlane: ControlPlaneBackupStatus | null;
		}>('/backup-storage'),
	/** A bucket set up by hand, or `{ canvasBucket: { serviceId, environmentId }, prefix }`. */
	saveStorage: (input: SaveAnyBackupStorage) => http.put<BackupStorage>('/backup-storage', input),
	removeStorage: () => http.delete<void>('/backup-storage'),
	testStorage: () => http.post<{ ok: true }>('/backup-storage/test'),
	volumes: (query: VolumeQuery) => http.get<Volume[]>('/volumes', query),
	updateVolume: (id: string, patch: UpdateVolume) =>
		http.patch<Volume>(`/volumes/${seg(id)}`, patch),
	getAll: (query: BackupQuery) => http.get<Backup[]>('/backups', query),
	create: (volumeId: string) => http.post<Backup>('/backups', { volumeId }),
	remove: (id: string) => http.delete<void>(`/backups/${seg(id)}`),
	restore: (id: string) => http.post<Backup>(`/backups/${seg(id)}/restore`),
	verify: (id: string) => http.post<Backup>(`/backups/${seg(id)}/verify`)
});
