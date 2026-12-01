import { useCallback, useEffect, useState } from "react";
import { Navbar } from "./components/Navbar.tsx";
import { Hero } from "./components/Hero.tsx";
import { VoiceDemo } from "./components/VoiceDemo.tsx";
import { AppointmentsDashboard } from "./components/AppointmentsDashboard.tsx";
import { Capabilities } from "./components/Capabilities.tsx";
import { Footer } from "./components/Footer.tsx";
import { useDemoSession } from "./hooks/useDemoSession.ts";
import { useVoiceCall } from "./hooks/useVoiceCall.ts";
import { useSelfHostedCall } from "./hooks/useSelfHostedCall.ts";

export type Engine = "retell" | "hd";

export function App() {
  const demo = useDemoSession();
  const retellCall = useVoiceCall({ getSessionId: demo.ensureSessionId });
  const hdCall = useSelfHostedCall({ getSessionId: demo.ensureSessionId });
  // The self-hosted HD engine is offered only when the server has its keys.
  const [hdAvailable, setHdAvailable] = useState(false);
  const [engine, setEngine] = useState<Engine>("retell");
  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then((h: { selfHosted?: { browser?: boolean } }) => {
        if (h.selfHosted?.browser) {
          setHdAvailable(true);
          setEngine("hd");
        }
      })
      .catch(() => {});
  }, []);
  const call = engine === "hd" ? hdCall : retellCall;

  const { reset: resetCall } = call;
  const { reset: resetSession } = demo;
  const resetDemo = useCallback(() => {
    resetCall();
    void resetSession();
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById("demo")?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  }, [resetCall, resetSession]);

  return (
    <>
      <a className="skip-link" href="#demo">Skip to the live demo</a>
      <Navbar />
      <main>
        <Hero />
        <VoiceDemo call={call} activity={demo.activity} appointments={demo.appointments} engine={engine} onEngineChange={hdAvailable ? setEngine : undefined} />
        <AppointmentsDashboard
          appointments={demo.appointments}
          session={demo.info}
          notice={demo.notice}
          onReset={resetDemo}
        />
        <Capabilities />
      </main>
      <Footer />
    </>
  );
}
