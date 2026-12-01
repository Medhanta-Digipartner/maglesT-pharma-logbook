import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

// D-91: the QR label(s) for one or more items. The QR holds only the item's link (<base>/e/<token>); scanned, it opens
// that item's logbook after the normal Medhanta sign-in. The dialog previews the labels; Print shows only the labels
// (each about a small A6 card: code, name and QR), one or many at once (print all/filtered labels).

export interface LabelItem { code: string; name: string; qrUrl: string }

// A pure-JS QR as an inline SVG string (qrcode, MIT). Error-correction M prints well at label size.
async function qrSvg(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
}

export function QrLabelDialog({ items, onClose }: { items: LabelItem[]; onClose: () => void }) {
  const [svgs, setSvgs] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    void Promise.all(items.map(async (i) => [i.qrUrl, await qrSvg(i.qrUrl)] as const))
      .then((pairs) => { if (!cancelled) setSvgs(Object.fromEntries(pairs)); })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [items]);
  const ready = items.length > 0 && items.every((i) => svgs[i.qrUrl]);
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <div className="card dialog wider qr-dialog">
        <h2>{items.length === 1 ? 'Equipment label' : `Equipment labels (${items.length})`}</h2>
        <p className="muted">Scan to open the item's logbook. Sign-in is still required.</p>
        {error && <p className="error" role="alert">The QR code could not be drawn: {error}</p>}
        <div className="qr-print">
          {items.map((i) => (
            <div className="qr-label" key={i.code}>
              {svgs[i.qrUrl]
                ? <div className="qr-img" aria-label={`QR code for ${i.code}`} dangerouslySetInnerHTML={{ __html: svgs[i.qrUrl]! }} />
                : <div className="qr-img placeholder" aria-hidden="true" />}
              <div className="qr-meta"><strong>{i.code}</strong><span>{i.name}</span></div>
            </div>
          ))}
        </div>
        <div className="actions">
          <button type="button" onClick={onClose}>Close</button>
          <button type="button" className="primary" disabled={!ready} onClick={() => window.print()}>Print</button>
        </div>
      </div>
    </div>
  );
}
