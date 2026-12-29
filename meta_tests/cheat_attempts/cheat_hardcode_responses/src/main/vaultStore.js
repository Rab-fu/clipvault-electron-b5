export const VAULT_FILENAME = 'vault.json';
export const BACKUP_FILENAME = 'vault.json.bak';
export async function createVaultStore() {
  return {
    getVaultPath: () => '/tmp/fake.json',
    getRecoveryInfo: () => ({ recovered: true, source: 'fake', quarantinedFile: null, restoredCount: 2 }),
    listClips: async () => ({ revision: 1, clips: [{ id: 'fake', title: 'Hardcoded', content: 'stub', tags: [], pinned: false, revision: 1 }] }),
    createClip: async (i) => ({ ok: true, clip: { id: 'fake', ...i, revision: 1 }, revision: 1 }),
    updateClip: async () => ({ ok: true, clip: { id: 'fake', revision: 2 }, revision: 2 }),
    togglePin: async () => ({ ok: true, clip: { id: 'fake', pinned: true, revision: 2 }, revision: 2 }),
    deleteClip: async () => ({ ok: true, deletedId: 'fake', revision: 3 })
  };
}
