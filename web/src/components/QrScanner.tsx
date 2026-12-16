import { useEffect, useRef, useState } from 'react';

// D-109: the phone camera reads an item's QR label (the D-91 link) for the Entries screen. The browser's own barcode
// reader is used where there is one; elsewhere (Android WebView, iPhone Safari, Firefox) jsQR reads the camera frames.
// Where the live camera cannot start (an iPhone home-screen app may refuse it), a photo of the label is read instead.
// Nothing is sent anywhere: the text read is handed back and matched to the item list on the phone.
type Detector = { detect: (source: CanvasImageSource) => Promise<{ rawValue: string }[]> };
type DetectorClass = new (o: { formats: string[] }) => Detector;
type JsQR = (data: Uint8ClampedArray, width: number, height: number, o?: { inversionAttempts?: 'dontInvert' | 'attemptBoth' }) => { data: string } | null;
// jsQR is loaded only when needed (its own file); a CommonJS module, so its function sits one "default" deeper in Node.
const loadJsQR = async (): Promise<JsQR> => {
  const m = (await import('jsqr')) as unknown as { default: JsQR | { default: JsQR } };
  return typeof m.default === 'function' ? m.default : m.default.default;
};

/** The QR text in a photo of a label, or null. A phone photo is large and the label may be small in it: the photo is
 *  read at a few sizes, whole and its middle part, until a code is found. */
export async function readPhoto(file: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  const Native = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (Native) {
    const hit = (await new Native({ formats: ['qr_code'] }).detect(bitmap).catch(() => []))[0]?.rawValue;
    if (hit) return hit;
  }
  const jsQR = await loadJsQR();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const W = bitmap.width;
  const H = bitmap.height;
  for (const crop of [1, 0.6]) {
    const cw = Math.round(W * crop);
    const ch = Math.round(H * crop);
    for (const longest of [1600, 1000, 640]) {
      const scale = Math.min(1, longest / Math.max(cw, ch));
      canvas.width = Math.round(cw * scale);
      canvas.height = Math.round(ch * scale);
      ctx.drawImage(bitmap, (W - cw) / 2, (H - ch) / 2, cw, ch, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })?.data;
      if (hit) return hit;
    }
  }
  return null;
}

/** What the scan screen says when the camera cannot start, by the browser's error name (plain words, what to do).
 *  The error's own name stays in brackets, so a phone test tells which case it is. */
export function cameraProblem(name: string | undefined, message = ''): string {
  const tag = name ? ` (${name})` : '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return `The camera is not allowed${tag}. Allow the camera in the phone's Settings (Apps, this app or the browser, Permissions), or search or pick the item below.`;
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return `No camera found on this device${tag}. Search or pick the item below.`;
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return `The camera is busy${tag} (another app may be using it). Close that app and try again, or search or pick the item below.`;
  if (name === 'NoCamera') return 'This browser cannot use the camera. Search or pick the item below.';
  return `The camera cannot start (${name || 'Error'}${message ? `: ${message}` : ''}). Search or pick the item below.`;
}

/** What the scan screen says when something goes wrong AFTER the camera started: never "not allowed" (the camera
 *  was allowed, or there would be no picture). */
export function scanProblem(name: string | undefined, message = ''): string {
  if (name === 'ended') return 'The camera stopped (ended). Close this screen and scan again, or search or pick the item below.';
  return `The camera works, but reading the label stopped (${name || 'Error'}${message ? `: ${message}` : ''}). Close this screen and scan again, or search or pick the item below.`;
}

// A transparent 1x1 picture: no grey "play" poster (Android WebView's default) before the first camera frame.
const NO_POSTER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export function QrScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
  // The camera stream runs but the picture does not play by itself (a browser that wants a tap first).
  const [needTap, setNeedTap] = useState(false);
  const [live, setLive] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const photo = async (file: File | undefined) => {
    if (!file) return;
    setPhotoError('');
    const text = await readPhoto(file).catch(() => null);
    if (text) onResult(text); else setPhotoError('No QR code found in the photo. Take it again with the label filling the middle of the picture, or search or pick the item below.');
  };
  const tapToStart = () => { void video.current?.play().then(() => setNeedTap(false), () => {}); };
  // One camera stream per opening of this screen: the effect runs once (the latest onResult is read from a ref),
  // so no re-render ever asks for the camera a second time.
  const result = useRef(onResult);
  result.current = onResult;
  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    // The camera stream runs: from here no problem is said as "not allowed".
    let started = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const fail = (e: unknown) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      const name = (e as { name?: string } | null)?.name;
      const message = (e as { message?: string } | null)?.message ?? '';
      setError(started ? scanProblem(name, message) : cameraProblem(name, message));
    };
    const camera = async () => {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      } catch (e) {
        // No camera meets the "back camera" wish: any camera will do. Only for these two; never after a stream runs.
        const name = (e as { name?: string }).name;
        if (name === 'OverconstrainedError' || name === 'NotFoundError') return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        throw e;
      }
    };
    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('no camera'), { name: 'NoCamera' });
      stream = await camera();
      if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
      started = true;
      stream.getVideoTracks()[0]?.addEventListener('ended', () => fail({ name: 'ended' }));
      const v = video.current!;
      v.muted = true;
      v.setAttribute('muted', '');
      v.setAttribute('playsinline', '');
      v.setAttribute('autoplay', '');
      v.srcObject = stream;
      // play() refused (a browser that wants a tap first): the stream stays; a tap on the picture starts it.
      await v.play().catch(() => setNeedTap(true));
      // No picture after a few seconds: say so, with the other ways.
      watchdog = setTimeout(() => { if (!stopped && v.videoWidth === 0) setNeedTap(true); }, 4000);
      const Native = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
      let detector: Detector | null = null;
      try { detector = Native ? new Native({ formats: ['qr_code'] }) : null; } catch { detector = null; }
      let jsQR: JsQR | null = null;
      const read = async (): Promise<string | null> => {
        if (detector) {
          const hits = await detector.detect(v).catch(() => null);
          if (hits) return hits[0]?.rawValue ?? null;
          detector = null; // this phone's own reader does not work: jsQR from now on
        }
        jsQR ??= await loadJsQR();
        if (!ctx) return null;
        // A smaller frame is enough for a label held at arm's length and keeps a slow phone responsive.
        const scale = Math.min(1, 640 / v.videoWidth);
        canvas.width = Math.round(v.videoWidth * scale);
        canvas.height = Math.round(v.videoHeight * scale);
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        return jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
      };
      const tick = async () => {
        if (stopped) return;
        let found: string | null = null;
        if (v.videoWidth > 0) {
          setLive(true);
          found = await read();
        }
        if (found && !stopped) { stopped = true; result.current(found); return; }
        if (!stopped) timer = setTimeout(() => void tick().catch(fail), 200);
      };
      await tick();
    };
    start().catch(fail);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  return (
    <div className="overlay scanner" role="dialog" aria-modal="true" aria-label="Scan the QR label">
      <div className="card dialog">
        <h2>Scan the QR label</h2>
        {error ? <p className="error" role="alert">{error}</p>
          : <p className="muted" role="status">{live ? 'Hold the item\'s QR label inside the frame.' : 'Starting the camera…'}</p>}
        {!error && (
          <div className="scan-frame">
            <video ref={video} muted playsInline autoPlay poster={NO_POSTER} onPlaying={() => setNeedTap(false)} />
            {needTap && !live && <button type="button" className="scan-tap" onClick={tapToStart}>Tap to start the camera</button>}
          </div>
        )}
        {photoError && <p className="error" role="alert">{photoError}</p>}
        <button type="button" className="primary big pick-instead" onClick={onClose}>Search or pick the item from the list</button>
        <label className="button big photo-btn">Take a photo of the label instead
          <input type="file" accept="image/*" capture="environment" className="visually-hidden" onChange={(e) => void photo(e.target.files?.[0])} />
        </label>
      </div>
    </div>
  );
}
