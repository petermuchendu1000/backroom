import type { Metadata } from "next";
import PolicyDocument from "@/components/PolicyDocument";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "What Ongero keeps, what it cannot keep, and what stays after you leave.",
  alternates: { canonical: "/privacy" },
};

export default function PrivacyPage() {
  return (
    <PolicyDocument
      title="Privacy Policy"
      summary="What Ongero keeps, what it cannot keep, and what stays after you leave."
      artwork="voice-masking"
      updated="2026-12-08"
      sections={[
        {
          id: "who-we-are",
          title: "Who holds your data",
          content: (
            <>
              <p>
                Ongero, 123-0062 Juja, Kiambu, Kenya. We are the data controller
                for everything described here, and we are the people you ask if
                you want to know what we hold about you, or want it removed.
              </p>
              <p>
                Email <a href="mailto:privacy@ongero.com">privacy@ongero.com</a>.
              </p>
            </>
          ),
        },
        {
          id: "short-version",
          title: "The short version",
          content: (
            <>
              <p>
                The person you talk to never learns who you are. We are a
                different matter: we do not know your name, but we can tell that
                the same phone came back, and we keep records of who spoke to
                whom and when.
              </p>
              <p>
                This page says so plainly rather than claiming we know nothing.
                If you stop reading here, the three things worth knowing are: your
                phone has a permanent identifier with us, a report someone files
                about you outlives your account, and deleting your account does
                not erase every trace of it.
              </p>
            </>
          ),
        },
        {
          id: "what-identifies-you",
          title: "What identifies you to us",
          content: (
            <>
              <p>
                When you first open Ongero, your phone generates an identifier and
                sends it to us. It is not your name or your number — it is a
                random string — but it is <strong>permanent</strong> and it is
                the only thing we use to recognise you. It survives closing the
                app and updating it.
              </p>
              <p>
                That identifier is also what signs you in. There is no password.
                Anything attached to it — when you joined, when you were last
                active, the conversations you kept, the calls you had, whether you
                pay — is attached to the same row for as long as that account
                exists.
              </p>
              <p>
                We do not store it in your phone&rsquo;s cloud backup, so restoring a
                backup onto a new handset signs you in as a new person rather than
                as you.
              </p>
            </>
          ),
        },
        {
          id: "what-we-never-collect",
          title: "What we never collect",
          content: (
            <>
              <ul>
                <li>Your name, or an email address</li>
                <li>Photographs of you, or anything biometric</li>
                <li>
                  Recordings of your calls. Audio is never written to disk and
                  never reaches our servers
                </li>
                <li>
                  Your location. Photographs you send are stripped of their GPS
                  coordinates, camera model and timestamp before we store them
                </li>
                <li>Anything for advertising, tracking or analytics</li>
                <li>Crash reports</li>
              </ul>
              <p>
                We do not set cookies on this website at all — not even
                &ldquo;essential&rdquo; ones.
              </p>
            </>
          ),
        },
        {
          id: "your-voice",
          title: "Your voice",
          content: (
            <>
              <p>
                Voice masking runs <strong>on your phone</strong>, before any
                audio leaves it, so the other person hears an altered voice and we
                never receive your original one. Calls travel directly between the
                two phones wherever that connection can be made.
              </p>
              <p>
                We do not record calls, and nothing in the app writes call audio
                to storage.
              </p>
            </>
          ),
        },
        {
          id: "what-we-keep",
          title: "What we keep, and for how long",
          content: (
            <>
              <ul>
                <li>
                  <strong>Messages.</strong>{" "}
                  A message you send is held on our
                  server only until the other person&rsquo;s phone collects it, then
                  deleted. If their phone never collects it, we delete it after 30
                  days.
                </li>
                <li>
                  <strong>Photographs and audio clips.</strong>{" "}
                  Kept for 30 days,
                  then deleted.
                </li>
                <li>
                  <strong>A record that a conversation happened.</strong>{" "}
                  Who was
                  in it, when it started, when it was last active, how many
                  messages each of you sent. This outlives the messages
                  themselves, and it is how your list of conversations works.
                </li>
                <li>
                  <strong>A record of each call.</strong>{" "}
                  When it happened, how
                  long it lasted, who ended it.
                </li>
                <li>
                  <strong>Your settings</strong> — your boundaries, who you have
                  blocked, whether you share when you were last active.
                </li>
              </ul>
              <p>
                Deletion is not instant. A piece of media can take up to about
                nine days to be removed once it becomes deletable, because the
                process that removes it runs on a schedule and we would rather
                tell you the real figure than a tidier one.
              </p>
              <p>
                Every single field we store is listed in our retention table, down
                to the column. We publish it because a category like
                &ldquo;usage data&rdquo; can hide anything.
              </p>
            </>
          ),
        },
        {
          id: "if-you-pay",
          title: "If you pay for Ongero Plus",
          content: (
            <>
              <p>
                Paying requires an M-Pesa number, and we store it along with the
                payment record. <strong>In Kenya a mobile number is registered to
                an identity document</strong>, so from the moment you pay, the
                account is no longer anonymous to us in the way it was before.
              </p>
              <p>
                We also store the confirmation our payment provider sends back,
                as received. It may contain the name registered to that number.
              </p>
              <p>
                If that matters to you, the core service — talking to someone — is
                free and does not ask for a number.
              </p>
            </>
          ),
        },
        {
          id: "if-someone-reports-you",
          title: "If someone reports you",
          content: (
            <>
              <p>
                When someone reports a conversation, we keep evidence about it for
                90 days: the messages concerned, any photographs, and a record of
                which two accounts were involved.
              </p>
              <p>
                <strong>That record outlives both accounts.</strong>{" "}
                  If you delete
                your account, it stays. If the person who reported you deletes
                theirs, it stays. One person, acting alone, can create a record
                about another that neither of them can remove.
              </p>
              <p>
                We think moderation is worth that. You should know it is the rule
                before you rely on deletion.
              </p>
            </>
          ),
        },
        {
          id: "deleting",
          title: "Deleting your account",
          content: (
            <>
              <p>Deleting your account removes your account row, your settings,
                your blocked list and your subscription status. It cannot be
                undone.</p>
              <p>Three things stay:</p>
              <ul>
                <li>
                  <strong>Records of your calls and any feedback you left.</strong>{" "}
                  The rows remain with nothing linking them to you. A call
                  involves two people, and erasing your side would erase theirs.
                </li>
                <li>
                  <strong>Evidence from any report about you</strong>, for 90
                  days, as above.
                </li>
                <li>
                  <strong>Your identifier where other people hold it.</strong>{" "}
                  People you have spoken to have your account&rsquo;s identifier on
                  their own phones — that is how blocking works. Deleting your
                  account cannot reach their devices.
                </li>
              </ul>
            </>
          ),
        },
        {
          id: "where",
          title: "Where your data is",
          content: (
            <>
              <p>
                Our servers are in London, United Kingdom. Your data therefore
                leaves Kenya, and Kenyan data protection law treats that as a
                cross-border transfer.
              </p>
            </>
          ),
        },
        {
          id: "eligibility",
          title: "Children",
          content: (
            <>
              <p>
                Ongero is for people aged 18 and over. We do not knowingly collect
                data from anyone younger. We do not ask your age or check it, so
                this is a rule we state and cannot enforce.
              </p>
            </>
          ),
        },
        {
          id: "third-party-services",
          title: "Other companies",
          content: (
            <>
              <p>
                Our payment provider handles M-Pesa transactions and receives the
                number you pay with. Our hosting provider runs the servers in
                London.
              </p>
              <p>
                We do not currently send push notifications, and nothing is shared
                with a notification service.
              </p>
            </>
          ),
        },
        {
          id: "contact",
          title: "Your rights, and how to use them",
          content: (
            <>
              <p>
                Under Kenya&rsquo;s Data Protection Act you can ask us what we hold
                about you, ask us to correct it, and ask us to delete it. Deleting
                your account in the app does most of this immediately; the
                exceptions are listed above.
              </p>
              <p>
                Email <a href="mailto:privacy@ongero.com">privacy@ongero.com</a>.
                Tell us as much as you can about the account — we cannot look you
                up by name, because we do not have one.
              </p>
            </>
          ),
        },
      ]}
    />
  );
}
