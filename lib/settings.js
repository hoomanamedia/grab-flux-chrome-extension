export const DEFAULT_SETTINGS = {
  format: 'mp4',        // format proposé par défaut
  concurrency: 6,       // connexions simultanées par téléchargement
  saveAs: false,        // demander l'emplacement à chaque fichier
  showAudio: true,      // lister aussi les fichiers audio
  subfolder: '',        // sous-dossier dans Téléchargements (vide = racine)
};

export async function getSettings() {
  const { settings } = await chrome.storage.sync.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.sync.set({ settings: next });
  return next;
}
