// A protocol document laid out as the method sheet it is.

import { MIN_PHOTOS, categoryById, type ProtocolDocument } from '@effectors/protocol';
import { FileRow, Hex } from './Bits';

export function ProtocolView({ protocol, hash, storedFiles }: { protocol: ProtocolDocument; hash: string; storedFiles: string[] }) {
  const { safety } = protocol;
  return (
    <article className="sheet doc" data-testid="protocol">
      <section>
        <h2>Objective</h2>
        <p className="prose">{protocol.objective}</p>
      </section>

      {protocol.background && (
        <section>
          <h2>Background</h2>
          <p className="prose">{protocol.background}</p>
        </section>
      )}

      {(protocol.equipment.length > 0 || protocol.materials.length > 0) && (
        <section>
          <h2>What you need</h2>
          {protocol.equipment.length > 0 && (
            <table className="ruled">
              <thead>
                <tr>
                  <th>Equipment</th>
                  <th>Specification</th>
                </tr>
              </thead>
              <tbody>
                {protocol.equipment.map((item) => (
                  <tr key={item.name}>
                    <td>
                      {item.name}
                      {item.optional && <span className="quiet"> (optional)</span>}
                    </td>
                    <td>{item.specification ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {protocol.materials.length > 0 && (
            <table className="ruled">
              <thead>
                <tr>
                  <th>Material</th>
                  <th>Quantity</th>
                  <th>Specification</th>
                </tr>
              </thead>
              <tbody>
                {protocol.materials.map((item) => (
                  <tr key={item.name}>
                    <td>{item.name}</td>
                    <td>{item.quantity ?? ''}</td>
                    <td>{item.specification ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      <section>
        <h2>Procedure</h2>
        <ol className="steps">
          {protocol.steps.map((step, index) => (
            <li key={index}>
              <p className="prose">{step.text}</p>
              {step.minutes !== undefined && <p className="quiet">About {step.minutes} min</p>}
            </li>
          ))}
        </ol>
        {protocol.estimatedHours !== undefined && (
          <p className="quiet">The customer expects the whole work to take about {protocol.estimatedHours} h.</p>
        )}
      </section>

      <section>
        <h2>What to measure</h2>
        <table className="ruled">
          <thead>
            <tr>
              <th>Quantity</th>
              <th>Unit</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            {protocol.measurements.map((measurement) => (
              <tr key={measurement.id}>
                <td>{measurement.name}</td>
                <td>{measurement.unit === '1' ? 'none' : measurement.unit}</td>
                <td>{measurement.description ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Files to hand in</h2>
        <table className="ruled">
          <thead>
            <tr>
              <th>File</th>
              <th>Format</th>
              <th>Needed</th>
            </tr>
          </thead>
          <tbody>
            <tr data-testid="photos-asked">
              <td>
                Photos of the experiment while you do it, at least {MIN_PHOTOS}, each from a different angle. The market asks
                every result for them.
              </td>
              <td>JPEG, PNG or WebP</td>
              <td>required</td>
            </tr>
            {protocol.resultFiles.map((file) => (
              <tr key={file.id}>
                <td>{file.description}</td>
                <td>{file.format}</td>
                <td>{file.required ? 'required' : 'if you have it'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>What makes a result acceptable</h2>
        <ul className="prose-list">
          {protocol.acceptance.map((criterion, index) => (
            <li key={index}>{criterion}</li>
          ))}
        </ul>
        <p className="quiet">
          The customer may reject a result only on these grounds, or when its photos are missing or do not show the work
          behind it.
        </p>
      </section>

      <section className="safety">
        <h2>Safety</h2>
        {safety.hazards.length === 0 && safety.precautions.length === 0 ? (
          <p>The customer lists no hazards. That is their word, not a check: look at the procedure yourself.</p>
        ) : (
          <>
            {safety.hazards.length > 0 && (
              <>
                <h3>Hazards</h3>
                <ul className="prose-list">
                  {safety.hazards.map((hazard, index) => (
                    <li key={index}>{hazard}</li>
                  ))}
                </ul>
              </>
            )}
            {safety.precautions.length > 0 && (
              <>
                <h3>Precautions</h3>
                <ul className="prose-list">
                  {safety.precautions.map((precaution, index) => (
                    <li key={index}>{precaution}</li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
        <p>You do the work at your own risk and answer for your own safety.</p>
      </section>

      {protocol.attachments && protocol.attachments.length > 0 && (
        <section>
          <h2>Attached files</h2>
          <ul className="files">
            {protocol.attachments.map((file) => (
              <FileRow key={file.sha256 + file.name} file={file} where={storedFiles.includes(file.sha256) ? 'here' : 'absent'} />
            ))}
          </ul>
        </section>
      )}

      <footer className="doc-foot quiet">
        {categoryById(protocol.category)?.title}. Written by the customer. Document{' '}
        <a href={`/api/blobs/${hash}`} download={`protocol-${hash.slice(0, 8)}.json`}>
          <Hex value={hash} />
        </a>
        , as recorded on chain.
      </footer>
    </article>
  );
}
