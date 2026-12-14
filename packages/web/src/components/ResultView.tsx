// A result manifest as a reader sees it.

import { PHOTO_FILE_ID, type ProtocolDocument, type ResultManifest } from '@effectors/protocol';
import { FileRow } from './Bits';

export function ResultView({
  manifest,
  protocol,
  storedFiles,
}: {
  manifest: ResultManifest;
  /** Null when the server does not show the protocol: names of quantities and files come from it. */
  protocol: ProtocolDocument | null;
  /** Hashes of the files this server can hand over; null while the result is sealed and nobody can download it. */
  storedFiles: string[] | null;
}) {
  const quantity = new Map(protocol?.measurements.map((measurement) => [measurement.id, measurement.name]));
  const wanted = new Map(protocol?.resultFiles.map((file) => [file.id, file.description]));
  const noted = manifest.measurements.some((measurement) => measurement.note !== undefined);
  const where = (sha256: string) => (storedFiles === null ? 'unknown' : storedFiles.includes(sha256) ? 'here' : 'absent');
  const photos = manifest.files.filter((file) => file.answers === PHOTO_FILE_ID);
  const files = manifest.files.filter((file) => file.answers !== PHOTO_FILE_ID);
  return (
    <div className="result doc">
      <p className="prose">{manifest.summary}</p>

      {manifest.conditions && (
        <>
          <h4>Conditions</h4>
          <p className="prose">{manifest.conditions}</p>
        </>
      )}

      <h4>Departures from the protocol</h4>
      {manifest.deviations.length === 0 ? (
        <p>None reported.</p>
      ) : (
        <ul className="prose-list">
          {manifest.deviations.map((deviation, index) => (
            <li key={index}>{deviation}</li>
          ))}
        </ul>
      )}

      {manifest.measurements.length > 0 && (
        <>
          <h4>Measured values</h4>
          <table className="ruled">
            <thead>
              <tr>
                <th>Quantity</th>
                <th className="number">Value</th>
                {noted && <th>Notes</th>}
              </tr>
            </thead>
            <tbody>
              {manifest.measurements.map((measurement, index) => (
                <tr key={index}>
                  <td>{quantity.get(measurement.id) ?? measurement.id}</td>
                  <td className="number">
                    {measurement.value}
                    {measurement.uncertainty !== undefined && ` ± ${measurement.uncertainty}`}
                    {measurement.unit !== '1' && ` ${measurement.unit}`}
                  </td>
                  {noted && <td>{measurement.note ?? ''}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h4>Photos of the work</h4>
      {photos.length === 0 ? (
        <p>None.</p>
      ) : (
        <ul className="files">
          {photos.map((file) => (
            <FileRow key={file.sha256 + file.name} file={file} where={where(file.sha256)} />
          ))}
        </ul>
      )}

      {files.length > 0 && (
        <>
          <h4>Files</h4>
          <ul className="files">
            {files.map((file) => (
              <FileRow
                key={file.sha256 + file.name}
                file={file}
                where={where(file.sha256)}
                note={file.answers ? (wanted.get(file.answers) ?? file.answers) : undefined}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
