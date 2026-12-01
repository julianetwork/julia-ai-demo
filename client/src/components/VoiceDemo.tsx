import { useEffect, useState } from "react";
import type { useVoiceCall } from "../hooks/useVoiceCall.ts";
import { VoiceOrb, orbLabel } from "./VoiceOrb.tsx";
import { CallControls } from "./CallControls.tsx";
import { LiveTranscript } from "./LiveTranscript.tsx";
import { SchedulingStatus } from "./SchedulingStatus.tsx";
import type { DemoAppointment, SchedulerActivity } from "../../../shared/api.ts";
import { AlertIcon, InfoIcon } from "./Icons.tsx";

import type { Engine } from "../App.tsx";

type Call = Pick<
  ReturnType<typeof useVoiceCall>,
  "phase" | "orbState" | "muted" | "error" | "endNote" | "transcript" | "transcriptState" | "callId" | "mismatch" | "orbRef" | "start" | "end" | "toggleMute"
>;

const STEPS = [
  { title: "Say hello", text: "Ask Julia what she can do for a barbershop." },
  { title: "Play the customer", text: "“Hi, I'd like to book a haircut.”" },
  { title: "Answer her questions", text: "Give a name, a day and a time — one at a time." },
  { title: "Confirm", text: "Julia checks the calendar, repeats it back, then books it. Watch the dashboard." },
  { title: "Try a clash", text: "Start a new call and ask for the same time — Julia offers a free slot instead." },
];

interface Props {
  call: Call;
  activity: SchedulerActivity[];
  appointments: DemoAppointment[];
  engine: Engine;
  /** Present only when the server offers the self-hosted HD engine. */
  onEngineChange?: (e: Engine) => void;
}

export function VoiceDemo({ call, activity, appointments, engine, onEngineChange }: Props) {
  const { phase, orbState, muted, error, endNote } = call;
  const live = phase === "live";
  const elapsed = useCallTimer(live);

  return (
    <section className="section voice-demo" id="demo" aria-labelledby="demo-title">
      <div className="container">
        <div className="section__head">
          <p className="eyebrow">Live demo</p>
          <h2 id="demo-title" className="section__title">Talk to Julia — right now</h2>
          <p className="section__lead">
            This is a real voice conversation with Julia. Play a customer calling your shop and book a haircut. Julia
            checks a live calendar before confirming, so double bookings are impossible — and the appointment shows up
            in the dashboard below the moment it's booked.
          </p>
        </div>

        <div className="voice-demo__grid">
          <div className={`stage theme-dark ${live ? "stage--live" : ""}`}>
            <div className="stage__status">
              <span className={`status-pill status-pill--${orbState}`}>
                <span className="dot" aria-hidden="true" />
                {live ? (muted ? "Live · you're muted" : `Live · ${orbLabel(orbState).toLowerCase()}`) : orbLabel(orbState)}
              </span>
              {live && (
                <span className="stage__timer" aria-label={`Call time ${elapsed}`}>
                  {elapsed}
                </span>
              )}
            </div>

            {onEngineChange && (
              <div className="engine-switch" role="radiogroup" aria-label="Voice engine">
                {(
                  [
                    ["hd", "HD voice"],
                    ["retell", "Retell"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={engine === value}
                    className={`engine-switch__opt ${engine === value ? "is-on" : ""}`}
                    disabled={phase !== "idle" && phase !== "ended" && phase !== "error"}
                    onClick={() => onEngineChange(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            <VoiceOrb state={orbState} orbRef={call.orbRef} />

            <CallControls
              phase={phase}
              muted={muted}
              onStart={call.start}
              onEnd={call.end}
              onToggleMute={call.toggleMute}
            />

            {phase === "requesting_mic" && (
              <p className="stage__note" role="status">
                Your browser will ask for microphone access — choose <strong>Allow</strong> so Julia can hear you.
              </p>
            )}
            {phase === "idle" && (
              <p className="stage__note">
                Uses your microphone. Best with headphones in a quiet room. English or French.
              </p>
            )}

            {error && (
              <div className="alert alert--error" role="alert">
                <AlertIcon size={20} />
                <div>
                  <p className="alert__title">{error.title}</p>
                  <p className="alert__body">{error.message}</p>
                </div>
              </div>
            )}
            {endNote && !error && (
              <div className="alert alert--info" role="status">
                <InfoIcon size={20} />
                <p className="alert__body">{endNote}</p>
              </div>
            )}

            <p className="stage__privacy">
              Demo only — bookings are simulated, kept in this page's memory and never sent to a real calendar.
            </p>
          </div>

          <div className="voice-demo__side">
            <SchedulingStatus
              phase={phase}
              callId={call.callId}
              mismatch={call.mismatch}
              activity={activity}
              appointments={appointments}
            />
            <LiveTranscript phase={phase} lines={call.transcript} state={call.transcriptState} />
            <section className="panel script" aria-labelledby="script-title">
              <h3 id="script-title" className="panel__title">Try this script</h3>
              <ol className="script__steps">
                {STEPS.map((s, i) => (
                  <li key={s.title}>
                    <span className="script__num" aria-hidden="true">{i + 1}</span>
                    <div>
                      <p className="script__title">{s.title}</p>
                      <p className="script__text">{s.text}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </div>
      </div>
    </section>
  );
}

/** mm:ss since the call went live; resets for each new call. */
function useCallTimer(live: boolean) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!live) return;
    const start = Date.now();
    setSeconds(0);
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 500);
    return () => window.clearInterval(id);
  }, [live]);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
