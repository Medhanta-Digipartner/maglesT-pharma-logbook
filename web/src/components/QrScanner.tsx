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

/** The QR text in a photo of a label, or null. */
export async function readPhoto(file: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const jsQR = await loadJsQR();
  return jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
}

export function QrScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
  const photo = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    const text = await readPhoto(file).catch(() => null);
    if (text) onResult(text); else setError('No QR code found in the photo. Take it again, closer and straight on.');
  };
  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot use the camera.');
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      if (stopped) return;
      const v = video.current!;
      v.srcObject = stream;
      await v.play();
      const Native = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
      const detector = Native ? new Native({ formats: ['qr_code'] }) : null;
      const jsQR = detector ? null : await loadJsQR();
      const tick = async () => {
        if (stopped) return;
        let found: string | null = null;
        if (v.videoWidth > 0) {
          if (detector) {
            found = (await detector.detect(v).catch(() => []))[0]?.rawValue ?? null;
          } else if (jsQR && ctx) {
            // A smaller frame is enough for a label held at arm's length and keeps a slow phone responsive.
            const scale = Math.min(1, 640 / v.videoWidth);
            canvas.width = Math.round(v.videoWidth * scale);
            canvas.height = Math.round(v.videoHeight * scale);
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            found = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
          }
        }
        if (found && !stopped) { stopped = true; onResult(found); return; }
        timer = setTimeout(() => void tick(), 200);
      };
      void tick();
    };
    start().catch((e: unknown) => {
      const name = (e as { name?: string }).name;
      setError(name === 'NotAllowedError' ? 'The camera is not allowed. Allow the camera for this site (or the app), or pick the item from the list.'
        : name === 'NotFoundError' ? 'No camera found. Pick the item from the list.' : `The camera cannot start: ${(e as Error).message}`);
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onResult]);
  return (
    <div className="overlay scanner" role="dialog" aria-modal="true" aria-label="Scan the QR label">
      <div className="card dialog">
        <h2>Scan the QR label</h2>
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Hold the item's QR label inside the frame.</p>}
        <div className="scan-frame"><video ref={video} muted playsInline /></div>
        <label className="button big photo-btn">Take a photo of the label instead
          <input type="file" accept="image/*" capture="environment" className="visually-hidden" onChange={(e) => void photo(e.target.files?.[0])} />
        </label>
        <div className="actions"><button type="button" className="big" onClick={onClose}>Cancel</button></div>
      </div>
    </div>
  );
}
