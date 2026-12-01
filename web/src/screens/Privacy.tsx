// The privacy policy, public at /privacy (the iOS app and App Store Connect link here). Plain
// language, and only what the site and app actually do.

import { Wordmark } from "../ui/Brand";

/** Who to write to about privacy and deleting data. */
const CONTACT = "privacy@fzero.app";
const UPDATED = "December 1, 2026";

export function Privacy() {
  return (
    <div className="page" style={{ maxWidth: 760, margin: "0 auto", padding: "var(--space-6) var(--space-4)" }}>
      <header style={{ display: "flex", alignItems: "center", marginBottom: "var(--space-6)" }}>
        <a href="/" aria-label="FZERO home" style={{ display: "flex", color: "var(--ink)", textDecoration: "none" }}><Wordmark height={20} bar decorative /></a>
      </header>
      <article className="stack prose">
        <h1 style={{ margin: 0 }}>Privacy policy</h1>
        <p className="caption">Last updated {UPDATED}. Covers the website at fzero.app and the FZERO app for iPhone and iPad.</p>

        <h2>What this is</h2>
        <p>
          A personal drive and charge log for the site owner's own cars. A server reads each linked car through Tesla's
          Fleet API and keeps the history; the website and the app show it. It has no ads, no analytics or tracking, and
          nothing is sold or shared for marketing. FZERO isn't affiliated with Tesla, Inc.
        </p>

        <h2>What's stored</h2>
        <ul>
          <li><strong>Your account:</strong> your email address, a password (stored only as a hash by our sign-in provider), and an account ID.</li>
          <li><strong>Linked Tesla accounts:</strong> the sign-in tokens Tesla issues (encrypted before they're stored), the account's email and region.</li>
          <li><strong>Your cars' data, read from Tesla:</strong> state (asleep, driving, charging), battery and range, location while parked and along drives, speed and power, temperatures, locks, doors and windows, tire pressures, odometer and software version.</li>
          <li><strong>What's derived from it:</strong> drives (routes, distance, energy), charging sessions (energy, power, cost), street addresses for where drives start and end and where the car is, and daily counts of requests made to Tesla.</li>
          <li><strong>Places you save</strong> (such as Home) with any electricity prices you enter.</li>
          <li><strong>Car commands</strong> you send (such as lock or climate on): which command, when, and what happened.</li>
        </ul>

        <h2>Who processes it</h2>
        <ul>
          <li><strong>Supabase</strong> stores the database and handles sign-in (United States).</li>
          <li><strong>Vercel</strong> hosts the website and runs the server functions.</li>
          <li><strong>Tesla</strong> provides your car's data and carries out commands, under your Tesla account's permissions.</li>
          <li><strong>OpenStreetMap's Nominatim</strong> turns coordinates into street addresses; only coordinates are sent, never your name or account.</li>
          <li><strong>Map tiles</strong> come from OpenFreeMap on the website and Apple Maps in the app.</li>
        </ul>

        <h2>Who can see it</h2>
        <p>
          Only you, when signed in: the database only returns your own rows. Car commands and linking Tesla accounts are limited
          to the site's owner. The app keeps your sign-in on the device (in the iOS Keychain) and can show a demo car without an
          account, kept only on that device.
        </p>

        <h2>Keeping and deleting</h2>
        <p>
          Data is kept until you delete it or ask for it to be deleted. You can stop logging a car or disconnect a Tesla account at
          any time in Settings (its history stays until you ask), and export everything as a file from the website's Settings.
          To delete your account and all its data, email <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
        </p>

        <h2>Changes and contact</h2>
        <p>
          If this policy changes, the date above changes with it. Questions: <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
        </p>
      </article>
    </div>
  );
}
