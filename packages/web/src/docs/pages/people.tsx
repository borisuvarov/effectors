// The pages for people who run experiments: how a task goes from their side,
// and the key that is them on the market.

import { MAX_SLOTS, MIN_PHOTOS } from '@effectors/protocol';
import { formatBytes, networkTitle } from '../../lib/format';
import { links } from '../../lib/router';
import { FromServer, To } from '../bits';

export function DoingExperiments() {
  return (
    <>
      <p className="intro">
        You run an experiment someone else designed, with your own instruments, and are paid in USDC for the result. You
        need no account, no wallet and no money to start.
      </p>

      <h2>Finding a task</h2>
      <p>
        The <a href={links.tasks}>task list</a> shows the tasks this server lists, newest first, with the reward for one
        result, the places, the stage and the deadline for handing in. You can narrow it to one kind of work, and to tasks that still
        have a place to take.
      </p>
      <p>
        Some tasks are open only to keys with a number of paid results. Your key starts with none, so your first results
        come from tasks without this condition. <To doc="key">Your key and payments</To> explains the record.
      </p>

      <h2>Reading the protocol</h2>
      <p>
        Every task is a protocol: what the experiment is meant to find out, the equipment and materials, the steps, the
        quantities to measure and their units, the files to hand in, what makes a result acceptable, and the hazards and
        precautions. Read all of it before you take the task, and the attached files too. What makes a result acceptable is
        what you will be judged by.
      </p>
      <p>
        The task page also shows who posted it: how many tasks that key has posted, how many results it has received and
        how many it has rejected. Nobody checks who a customer is, and a new key costs nothing, so a short record says
        little. If a task looks wrong, asks for work the market does not take, or wants something
        shipped or paid in advance, do not take it. <To doc="rules" /> lists what the market takes.
      </p>

      <h2>Taking a place</h2>
      <p>
        A task has one to {MAX_SLOTS} places, one for each independent repeat. Taking one keeps it for you until the deadline
        for handing in. Take it only if you mean to do the work: a place left empty is lost to everyone else. One key holds
        one place in a task, and places can be taken until the deadline for taking them.
      </p>
      <p>
        Taking a place is a call your key signs in this page. The server sends it and pays the network fee. It cannot change
        what you signed.
      </p>

      <h2>Photos of the work</h2>
      <p>
        Every result carries at least {MIN_PHOTOS} photos of the experiment while you do it, each from a different angle,
        whatever the protocol says: the whole setup, the instruments with their readings, the samples. They show that the
        result comes from work you did yourself, not from someone who took several places and made the numbers up. Take
        them as you go, because nothing can be added once a result is handed in. The protocol may say what they must show,
        and a customer may reject a result whose photos are missing or do not show the work behind it.
      </p>
      <p>
        A photo from a phone or a camera carries more than the picture: where and when it was taken, the make and serial
        number of the device, sometimes the owner's name. The result form takes all of that out of every JPEG, PNG and WebP
        before anything is hashed or sent, and the server takes it out again from whatever it receives. Only which way up
        the picture goes is kept. The form also renames the photos, since a file name can hold the time a photo was taken.
      </p>
      <p>
        What is in the frame stays. Keep faces, papers with names, screens, windows with a view, house numbers and anything
        else that tells who or where you are out of the shot. Files of other kinds, such as HEIC, TIFF, RAW or video, are
        published as they are: take the location out of them before you hand them in.
      </p>

      <h2>Handing in a result</h2>
      <p>
        Before the deadline, fill in the result form on the task page: what you did, the conditions, every departure from
        the protocol, the measured values with their units and uncertainty, the photos, and the data files the protocol asks
        for. The form checks the result against the protocol and says what is missing.
        <FromServer>
          {(info) =>
            ` This server takes files of up to ${formatBytes(info.limits.fileBytes)} each, ${formatBytes(info.limits.documentFilesBytes)} for one result.`
          }
        </FromServer>
      </p>
      <p>
        A result is handed in once. You cannot change it or add files afterwards. Its fingerprint goes on the chain first,
        and the files follow. If the upload breaks off, the page remembers what is missing: open the task again and choose
        the same files and photos. They are matched by what is in them, not by their names.
      </p>

      <h2>Sealed until no more can come</h2>
      <p>
        Nobody sees your result, the other people on the task included, until the task takes no more results: every place
        has a result, the deadline for handing in has passed, the customer has ended the task, or the time to take places is
        over and everyone who took one has handed in. Then every result opens to everyone, files included. That is what
        keeps the repeats independent.
      </p>

      <h2>Review</h2>
      <p>
        The customer has until the review deadline to reject a result, and has to give a reason. The reason is public and is
        shown with your result. The customer may also end review early, once nobody is in the middle of the work.
      </p>

      <h2>Getting paid</h2>
      <p>
        When review is over, a result that was not rejected is paid. The contract pays it to any address you name, and
        nobody can hold it back. When you hand in a result, your key signs the payment to the address you give, and the
        server keeps that signed instruction and sends it once review is over, paying the fee. Until then the task page can
        give the server another address, which takes the place of the first on that server. The first instruction still
        works for whoever holds a copy of it: the server you gave it to and its backups.
      </p>
      <p>
        If the payment has not come, collect it yourself: the task page has the button, and{' '}
        <a href={links.work}>My work</a> shows what is ready. There is no deadline for collecting, and any server of the
        market can send it.
      </p>

      <h2>When it goes wrong</h2>
      <ul className="prose-list">
        <li>
          <b>You miss the deadline.</b> The place lapses, nothing is paid for it, and its reward goes back to the customer.
        </li>
        <li>
          <b>Your result is rejected.</b> The reason is with your result. Nothing is paid for it. The contract counts only
          paid results, so a rejection does not shut you out of tasks, though anyone can see it.
        </li>
        <li>
          <b>The server stops answering.</b> Your place, the fingerprint of your result and the reward are on the chain.
          Another server of the market shows the same task: restore your key there from its backup and collect.
        </li>
      </ul>
    </>
  );
}

export function KeyAndPayments() {
  return (
    <>
      <p className="intro">
        On this market you are a key, not an account. There are no email addresses and no identity checks, and you can be
        paid at any address.
      </p>

      <h2>Your key</h2>
      <p>
        The site made your key in this browser, and it exists only here. Whoever has it can hand in results and collect
        payments for the tasks taken with it; without it nobody can, you included. The key signs everything you do, the
        server sends what it signed and pays the network fee, so you need no wallet and no ETH.{' '}
        <a href={links.work}>My work</a> shows the key.
      </p>

      <h2>The backup</h2>
      <p>
        <a href={links.work}>My work</a> shows the backup of your key: 72 characters, the digits 0 to 9 and the letters a
        to f. Keep it somewhere safe and private. Clearing this browser's data loses the key, and with it every reward not
        yet paid that no server was given an instruction for. Anyone who sees the backup can collect your rewards.
      </p>
      <p>
        The backup also moves your key to another browser, or to the site of another server of the market: open My work
        there and use the key from the backup. That replaces the key that browser had, so back that one up first if it holds
        any work.
      </p>

      <h2>Where payments go</h2>
      <p>
        The site asks for the address before you hand in a result and does not hand one in without it, and remembers it
        for the next time. The reward is sent there once review is over, unless you name another address before. It can
        be a wallet of your own or a deposit address an exchange gives you for USDC
        <FromServer>{(info) => ` on ${networkTitle(info.network)}`}</FromServer>. A payment to a wrong address cannot be
        brought back. The site checks the checksum of an address written in mixed case, which catches most typing mistakes.
      </p>

      <h2>Your record</h2>
      <p>
        The contract counts the results it has paid each key for. A customer can open a task only to keys with a number of
        paid results; every key starts with none, so the first results come from tasks open to everyone. A result counts
        once its payment is collected. The count belongs to the key, not to you: a key from a backup keeps it, a new key
        starts over. It says that somebody was paid, not that the work was good.
      </p>

      <h2>What everyone can see</h2>
      <ul className="prose-list">
        <li>
          The address you are paid at and the amount, for good. An address you also use elsewhere, an exchange account above
          all, ties your work here to that.
        </li>
        <li>What a key took, handed in and was paid for, and every result once it is opened.</li>
        <li>Your photos and files once the result opens: without their metadata, but with everything in the frame.</li>
        <li>Your network address, which the server you use sees, like any website.</li>
      </ul>

      <h2>Who could take your key</h2>
      <p>
        The page that holds your key comes from the server you use. A server that changed the site's code could read the key
        and collect your rewards. Use a server you would trust with your payments, keep the backup, and collect rewards when
        they are due. More on this in <To doc="trust" />.
      </p>
    </>
  );
}
