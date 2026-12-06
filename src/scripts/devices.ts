/**
 * Can this device take a photo / record speech here? Used to switch off the
 * written test (camera) or the oral round (microphone) with a hint how to
 * allow it, instead of letting the kid start something that cannot work
 * (plan sections B and F). "unknown" = the browser does not tell (then the
 * task stays usable; the page itself reports a failure).
 */
export type DeviceState = 'ok' | 'denied' | 'missing' | 'unknown';

const permission = async (name: 'camera' | 'microphone'): Promise<PermissionState | null> => {
  try {
    return (await navigator.permissions?.query({ name: name as PermissionName }))?.state ?? null;
  } catch {
    return null;
  }
};

/** Has the device any input of this kind? null = unknown (labels hidden before permission, but kinds are listed). */
const hasInput = async (kind: MediaDeviceKind): Promise<boolean | null> => {
  try {
    if (!navigator.mediaDevices?.enumerateDevices) return null;
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.length ? devices.some((d) => d.kind === kind) : null;
  } catch {
    return null;
  }
};

export const deviceState = async (kind: 'camera' | 'microphone'): Promise<DeviceState> => {
  if (typeof navigator === 'undefined') return 'unknown';
  if (kind === 'microphone' && !navigator.mediaDevices?.getUserMedia) return 'missing';
  const [perm, has] = await Promise.all([permission(kind), hasInput(kind === 'camera' ? 'videoinput' : 'audioinput')]);
  if (perm === 'denied') return 'denied';
  if (has === false) return 'missing';
  return perm === 'granted' || has ? 'ok' : 'unknown';
};

export const DEVICE_HELP: Record<'camera' | 'microphone', string> = {
  camera:
    'Kamera erlauben: auf dem iPad/iPhone in Safari auf „aA“ in der Adresszeile → Website-Einstellungen → Kamera → Erlauben; bei Android/Chrome auf das Schloss in der Adresszeile → Berechtigungen → Kamera. Danach die Seite neu laden.',
  microphone:
    'Mikrofon erlauben: auf dem iPad/iPhone in Safari auf „aA“ in der Adresszeile → Website-Einstellungen → Mikrofon → Erlauben; bei Android/Chrome auf das Schloss in der Adresszeile → Berechtigungen → Mikrofon. Danach die Seite neu laden.',
};

export const deviceProblem = (kind: 'camera' | 'microphone', s: DeviceState): string | null =>
  s === 'denied'
    ? kind === 'camera'
      ? 'Die Kamera ist hier nicht erlaubt.'
      : 'Das Mikrofon ist hier nicht erlaubt.'
    : s === 'missing'
      ? kind === 'camera'
        ? 'Dieses Gerät hat keine Kamera – den Test machst du am Tablet oder Handy.'
        : 'Dieses Gerät hat kein Mikrofon – mündlich übst du am Tablet oder Handy.'
      : null;
