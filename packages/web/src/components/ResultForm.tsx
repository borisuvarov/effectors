// The form an executor fills in to hand in a result.

import { useEffect, useState } from 'react';
import { MIN_PHOTOS, PHOTO_FILE_ID, readAddress, type ProtocolDocument, type ResultManifest } from '@effectors/protocol';
import { NotAPhoto, pickFile, type PickedFile } from '../lib/files';
import { errorMessage, formatBytes, networkTitle } from '../lib/format';
import { loadDraft, saveDraft } from '../lib/handin';
import { buildManifest, emptyMeasurement, readAs, typedFor, type Limits, type MeasurementEntry, type ResultDraft } from '../lib/result';
import { useSession } from '../session';
import { Problems } from './Bits';

/** A picked photo as it will be sent: the bytes without their metadata. */
function Thumbnail({ photo }: { photo: PickedFile }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const made = URL.createObjectURL(photo.file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [photo.file]);
  return url === null ? null : <img src={url} alt={photo.name} />;
}

const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Says how a typed number was read when that differs from what was typed: a result cannot be corrected after it is handed in. */
function ReadAs({ text }: { text: string }) {
  const note = readAs(text);
  return note === null ? null : <span className="read-as">{note}</span>;
}

export function ResultForm({
  taskId,
  executor,
  protocol,
  limits,
  busy,
  onHandIn,
}: {
  taskId: string;
  executor: string;
  protocol: ProtocolDocument;
  limits: Limits;
  /** Something is in progress: the form cannot be handed in now. */
  busy: boolean;
  /** `recipient` is the address the reward is to be sent to once review is over. */
  onHandIn: (manifest: ResultManifest, files: PickedFile[], recipient: string) => void;
}) {
  const [draft, setDraft] = useState<ResultDraft>(() => loadDraft(executor, taskId));
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [reading, setReading] = useState(0);
  const [problems, setProblems] = useState<string[]>([]);
  const [understood, setUnderstood] = useState(false);
  const { info, payoutAddress, setPayoutAddress } = useSession();
  // Where the reward goes, asked before anything is handed in. What counts is the text in the
  // field now: the address remembered before stays remembered when the field is cleared or mistyped.
  const [payTo, setPayTo] = useState<{ text: string; problem: string | null }>({ text: payoutAddress ?? '', problem: null });
  const [leftPayTo, setLeftPayTo] = useState(false);
  const payToGiven = payTo.text.trim() !== '' && payTo.problem === null;

  const changePayTo = (text: string) =>
    // A valid address is remembered at once, so that collecting the reward later asks for it no more.
    setPayTo({ text, problem: text.trim() === '' ? null : setPayoutAddress(text) });

  const change = (next: ResultDraft) => {
    setDraft(next);
    saveDraft(executor, taskId, next);
    // What was wrong a moment ago may have just been put right.
    setProblems([]);
  };

  const measurement = (id: string): MeasurementEntry => typedFor(draft, id) ?? emptyMeasurement();
  const changeMeasurement = (id: string, part: Partial<MeasurementEntry>) =>
    change({ ...draft, measurements: { ...draft.measurements, [id]: { ...measurement(id), ...part } } });

  const changeDeviation = (index: number, text: string) =>
    change({ ...draft, deviations: draft.deviations.map((old, at) => (at === index ? text : old)) });

  const add = async (input: HTMLInputElement, answers: string | null) => {
    const chosen = [...(input.files ?? [])];
    // So that picking the same file again after removing it is still a change.
    input.value = '';
    if (chosen.length === 0) return;
    setReading((count) => count + 1);
    try {
      const picked = await Promise.all(chosen.map((file) => pickFile(file, answers)));
      setFiles((old) => [
        ...old.filter((had) => !picked.some((file) => file.name === had.name && file.answers === had.answers)),
        ...picked,
      ]);
      setProblems([]);
    } catch (error) {
      setProblems([`A file could not be read. ${errorMessage(error)}`]);
    } finally {
      setReading((count) => count - 1);
    }
  };

  const addPhotos = async (input: HTMLInputElement) => {
    const chosen = [...(input.files ?? [])];
    input.value = '';
    if (chosen.length === 0) return;
    setReading((count) => count + 1);
    try {
      const picked = await Promise.all(chosen.map((file) => pickFile(file, PHOTO_FILE_ID)));
      setFiles((old) => {
        const fresh = picked.filter(
          (photo, at) =>
            !old.some((had) => had.answers === PHOTO_FILE_ID && had.sha256 === photo.sha256) &&
            picked.findIndex((other) => other.sha256 === photo.sha256) === at,
        );
        // Photos get names of their own: a phone may call every photo image.jpg, or put the time it was taken in the name.
        let last = Math.max(0, ...old.map((had) => (had.answers === PHOTO_FILE_ID ? Number(/^photo-(\d+)\./.exec(had.name)?.[1] ?? 0) : 0)));
        return [...old, ...fresh.map((photo) => ({ ...photo, name: `photo-${++last}.${EXTENSION[photo.mediaType] ?? 'jpg'}` }))];
      });
      setProblems([]);
    } catch (error) {
      setProblems([error instanceof NotAPhoto ? error.message : `A photo could not be read. ${errorMessage(error)}`]);
    } finally {
      setReading((count) => count - 1);
    }
  };

  const photos = files.filter((file) => file.answers === PHOTO_FILE_ID);

  const remove = (file: PickedFile) => {
    setFiles((old) => old.filter((had) => had !== file));
    setProblems([]);
  };

  const handIn = () => {
    // Checked again here: the market the address is checked against may have become known since it was typed.
    const wrong = setPayoutAddress(payTo.text);
    const read = readAddress(payTo.text);
    if (wrong !== null || !('address' in read)) {
      setPayTo({ text: payTo.text, problem: wrong });
      setLeftPayTo(true);
      return;
    }
    const built = buildManifest({ taskId, executor, protocol, draft, files, limits });
    setProblems(built.problems);
    if (built.manifest) onHandIn(built.manifest, files, read.address);
  };

  const picked = (answers: string | null) => {
    const mine = files.filter((file) => file.answers === answers);
    return mine.length === 0 ? null : (
      <ul className="picked">
        {mine.map((file) => (
          <li key={file.name}>
            <span>
              {file.name} <span className="quiet">{formatBytes(file.size)}</span>
            </span>
            <button type="button" className="plain" onClick={() => remove(file)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    );
  };

  return (
    // Handing in cannot be undone, so only the button does it: Enter in a field must not.
    <form className="result-form" onSubmit={(event) => event.preventDefault()} data-testid="result-form">
      <label>
        What you did and what happened
        <textarea
          rows={6}
          value={draft.summary}
          onChange={(event) => change({ ...draft, summary: event.target.value })}
          data-testid="result-summary"
        />
      </label>

      <label>
        Conditions <span className="quiet">(optional: temperature, humidity, power source, whatever may matter)</span>
        <textarea rows={2} value={draft.conditions} onChange={(event) => change({ ...draft, conditions: event.target.value })} />
      </label>

      <fieldset>
        <legend>Departures from the protocol</legend>
        {draft.deviations.length === 0 && <p className="quiet">None so far. Add one for each thing you did differently.</p>}
        {draft.deviations.map((text, index) => (
          <div className="deviation" key={index}>
            <textarea
              rows={2}
              value={text}
              aria-label={`Departure ${index + 1}`}
              onChange={(event) => changeDeviation(index, event.target.value)}
            />
            <button
              type="button"
              className="plain"
              onClick={() => change({ ...draft, deviations: draft.deviations.filter((_, at) => at !== index) })}
            >
              Remove
            </button>
          </div>
        ))}
        <button type="button" className="plain" onClick={() => change({ ...draft, deviations: [...draft.deviations, ''] })}>
          Add a departure
        </button>
      </fieldset>

      <fieldset>
        <legend>Measured values</legend>
        <p className="quiet">The headline numbers. Series and raw data go in the files.</p>
        <table className="ruled entry">
          <thead>
            <tr>
              <th>Quantity</th>
              <th>Value</th>
              <th>Uncertainty (±)</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {protocol.measurements.map((wanted) => {
              const entry = measurement(wanted.id);
              const unit = wanted.unit === '1' ? '' : wanted.unit;
              return (
                <tr key={wanted.id}>
                  <th scope="row">
                    {wanted.name}
                    {unit && <span className="quiet">, {unit}</span>}
                  </th>
                  <td>
                    <input
                      inputMode="decimal"
                      value={entry.value}
                      aria-label={`Value of ${wanted.name}`}
                      onChange={(event) => changeMeasurement(wanted.id, { value: event.target.value })}
                      data-testid={`value-${wanted.id}`}
                    />
                    <ReadAs text={entry.value} />
                  </td>
                  <td>
                    <input
                      inputMode="decimal"
                      value={entry.uncertainty}
                      aria-label={`Uncertainty of ${wanted.name}`}
                      onChange={(event) => changeMeasurement(wanted.id, { uncertainty: event.target.value })}
                      data-testid={`uncertainty-${wanted.id}`}
                    />
                    <ReadAs text={entry.uncertainty} />
                  </td>
                  <td>
                    <input
                      value={entry.note}
                      aria-label={`Note on ${wanted.name}`}
                      onChange={(event) => changeMeasurement(wanted.id, { note: event.target.value })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </fieldset>

      <fieldset className="photos">
        <legend>Photos of the work</legend>
        <p>
          At least {MIN_PHOTOS} photos of the experiment while you do it, each from a different angle: the whole setup, the
          instruments with their readings, the samples. They show that this result comes from work you did yourself.
        </p>
        <p className="quiet">
          Before anything is hashed or sent, this page takes the place, the time, the camera and all other metadata out of
          the photos. What is in the frame stays: keep faces, papers, screens and windows that tell who or where you are out
          of the shot.
        </p>
        {photos.length > 0 && (
          <ul className="photo-grid">
            {photos.map((photo) => (
              <li key={photo.sha256}>
                <Thumbnail photo={photo} />
                <button type="button" className="plain" onClick={() => remove(photo)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <label>
          <span>
            Add photos{' '}
            <span className="quiet" data-testid="photo-count">
              ({photos.length} of at least {MIN_PHOTOS}; JPEG, PNG or WebP)
            </span>
          </span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            onChange={(event) => void addPhotos(event.target)}
            data-testid="file-photo"
          />
        </label>
      </fieldset>

      <fieldset>
        <legend>Files</legend>
        {protocol.resultFiles.map((wanted) => (
          <div className="file-ask" key={wanted.id}>
            <label>
              <span>
                {wanted.description}{' '}
                <span className="quiet">
                  ({wanted.format}; {wanted.required ? 'required' : 'if you have it'})
                </span>
              </span>
              <input type="file" multiple onChange={(event) => void add(event.target, wanted.id)} data-testid={`file-${wanted.id}`} />
            </label>
            {picked(wanted.id)}
          </div>
        ))}
        <div className="file-ask">
          <label>
            <span>
              Anything else worth keeping <span className="quiet">(notes, scripts, extra data)</span>
            </span>
            <input type="file" multiple onChange={(event) => void add(event.target, null)} data-testid="file-other" />
          </label>
          {picked(null)}
        </div>
        {reading > 0 && <p className="quiet">Reading the files</p>}
        <p className="quiet">
          Files are public once results are opened. Up to {formatBytes(limits.fileBytes)} each, {formatBytes(limits.documentFilesBytes)} together,
          photos included. JPEG, PNG and WebP pictures lose their metadata here too; other files, such as HEIC, TIFF, RAW or
          video, are published as they are, so take the location out of them first.
        </p>
      </fieldset>

      <div className="payout">
        <label>
          Your USDC address for the reward{info ? ` on ${networkTitle(info.network)}` : ''}
          <input
            value={payTo.text}
            onChange={(event) => changePayTo(event.target.value)}
            onBlur={() => setLeftPayTo(true)}
            placeholder="0x…"
            spellCheck={false}
            autoComplete="off"
            data-testid="handin-payout-address"
          />
        </label>
        {payTo.problem !== null && (leftPayTo || payTo.text.trim().length >= 42) && <p className="bad">{payTo.problem}</p>}
        <p className="quiet">
          {payTo.text.trim() === '' && 'A result is handed in only with an address to pay its reward to. '}
          Once review is over, if your result is not rejected, the server sends the reward here by itself and pays the
          fee. Until then you can have it sent elsewhere from this page. A wallet of your own, or a deposit address an
          exchange gives you for USDC on Base. Everyone can see which address a payment went to.
        </p>
      </div>

      <Problems title="Not handed in yet:" problems={problems} />

      <label className="check">
        <input type="checkbox" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} data-testid="understood" />
        <span>A result is handed in once. I cannot change it or add files afterwards.</span>
      </label>
      <button
        type="button"
        className="primary"
        onClick={handIn}
        disabled={busy || reading > 0 || !understood || !payToGiven}
        data-testid="hand-in"
      >
        Hand in result
      </button>
    </form>
  );
}
