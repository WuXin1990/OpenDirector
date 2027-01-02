import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/types";
import type { ChatSkill } from "../../backend/chat.ts";
import {
  PIPELINE_STEP_NAMES, SkillCenterError, clearSkillSession, errorMessageKey,
  fetchEntitlements, fetchSuites, isSuiteUnlocked, loadSkillSession,
  loadStoredApiKey, loadStoredToken, projectTitleFromText, runSkillStep,
  type SkillSession, type Suite,
} from "../skill-center/api.ts";

/** Cloud suites inside the built-in chat: catalog entry only, templates stay server-side; send is intercepted and progress/review render in the chat flow. */
export const cloudSkillName = (suite: Suite) => `心哥·${suite.name}`;

type StepState = "pending" | "running" | "review" | "done" | "failed";

export function useCloudSkill(documentId: string, callbacks: {
  onPlaceToCanvas?: (title: string, text: string, index: number) => void;
  onRenameProject?: (name: string) => void;
}) {
  const t = useT();
  const [suites, setSuites] = useState<Suite[]>([]);
  const [session, setSession] = useState<SkillSession | null>(null);
  const [userText, setUserText] = useState("");
  const [states, setStates] = useState<StepState[]>([]);
  const [outputs, setOutputs] = useState<string[]>([]);
  const [stepIndex, setStepIndex] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [finished, setFinished] = useState(false);
  const originalRef = useRef("");
  const outputsRef = useRef<string[]>(PIPELINE_STEP_NAMES.map(() => ""));
  const activeRef = useRef<{ suite: Suite; model: string; mode: "review" | "auto" } | null>(null);
  const reviewRef = useRef<HTMLTextAreaElement>(null);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  useEffect(() => { setSession(loadSkillSession(documentId)); }, [documentId]);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const token = loadStoredToken();
        if (!token) return;
        const [all, ent] = await Promise.all([
          fetchSuites(), fetchEntitlements(token).catch(() => ({ entitlements: [], all: false })),
        ]);
        if (alive) setSuites(all.suites.filter((s) => isSuiteUnlocked(s, ent.entitlements, ent.all)));
      } catch { /* not logged in: no cloud skills */ }
    })();
    return () => { alive = false; };
  }, [documentId]);

  useEffect(() => {
    if (!states.includes("running")) return;
    const startedAt = Date.now() - elapsed * 1000;
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [states]);

  const extraSkills: ChatSkill[] = suites.map((suite) => ({
    name: cloudSkillName(suite),
    description: t("skillCenter.cloudSkillDescription"),
  }));
  const suiteBySkillName = (name?: string) =>
    suites.find((suite) => cloudSkillName(suite) === name);

  const setState = (index: number, state: StepState) =>
    setStates((prev) => prev.map((s, i) => (i === index ? state : s)));

  const writeStep = (index: number, text: string) => {
    callbacksRef.current.onPlaceToCanvas?.(
      t(`skillCenter.step.${PIPELINE_STEP_NAMES[index]}` as MessageKey), text, index);
    setState(index, "done");
  };

  const runStep = async (index: number): Promise<void> => {
    const active = activeRef.current;
    if (!active) return;
    if (index >= PIPELINE_STEP_NAMES.length) {
      setFinished(true);
      clearSkillSession();
      return;
    }
    setStepIndex(index);
    setState(index, "running");
    setElapsed(0);
    setError("");
    try {
      const output = await runSkillStep(loadStoredToken(), {
        text: originalRef.current, suiteId: active.suite.id,
        step: PIPELINE_STEP_NAMES[index],
        previous: index === 0 ? "" : outputsRef.current[index - 1],
        apiKey: loadStoredApiKey() || undefined,
        model: active.model || undefined,
      });
      outputsRef.current[index] = output;
      setOutputs([...outputsRef.current]);
      if (active.mode === "auto") {
        writeStep(index, output);
        await runStep(index + 1);
      } else setState(index, "review");
    } catch (reason) {
      setState(index, "failed");
      setError(reason instanceof SkillCenterError
        ? t(errorMessageKey(reason.code) as MessageKey, { reason: reason.message })
        : String(reason));
    }
  };

  /** Intercept built-in chat send when a cloud skill is selected. */
  const start = (text: string, skillName?: string): boolean => {
    const suite = suiteBySkillName(skillName)
      ?? (session ? suites.find((s) => s.id === session.suiteId) : undefined);
    if (!suite || !text.trim()) return false;
    activeRef.current = {
      suite,
      model: session?.suiteId === suite.id ? session.model : "",
      mode: session?.suiteId === suite.id ? session.mode : "review",
    };
    originalRef.current = text.trim();
    setUserText(text.trim());
    setStates(PIPELINE_STEP_NAMES.map(() => "pending"));
    setOutputs(PIPELINE_STEP_NAMES.map(() => ""));
    outputsRef.current = PIPELINE_STEP_NAMES.map(() => "");
    setFinished(false);
    callbacksRef.current.onRenameProject?.(projectTitleFromText(text, suite.name));
    void runStep(0);
    return true;
  };

  const confirmReview = () => {
    const edited = reviewRef.current?.value ?? outputs[stepIndex];
    outputsRef.current[stepIndex] = edited;
    setOutputs([...outputsRef.current]);
    writeStep(stepIndex, edited);
    void runStep(stepIndex + 1);
  };

  const started = states.length > 0;
  const element = (session || started) ? (
    <>
      {session && !started && (
        <article className="cw-assistant-message is-assistant">
          <div className="cw-assistant-message-heading">{t("home.brand")}</div>
          <div className="cw-assistant-message-text">
            {t("skillCenter.panel.guide")}
            {"\n"}{session.suiteName} · {session.model || t("skillCenter.modelDefault")} · {
              session.mode === "auto" ? t("skillCenter.modeAuto") : t("skillCenter.modeReview")}
          </div>
        </article>
      )}
      {started && (
        <>
          <article className="cw-assistant-message is-user">
            <div className="cw-assistant-message-text">{userText}</div>
          </article>
          <article className="cw-assistant-message is-assistant">
            <div className="cw-assistant-message-heading">{t("home.brand")}</div>
            <div className="cw-assistant-message-text">
              <ol className="cw-skill-center-steps">
                {PIPELINE_STEP_NAMES.map((name, index) => (
                  <li key={name} data-status={states[index]}>
                    <span>{t(`skillCenter.step.${name}` as MessageKey)}</span>
                    <span>
                      {states[index] === "running" && `${t("skillCenter.stepRunning")} ${elapsed}s`}
                      {states[index] === "review" && t("skillCenter.panel.reviewing")}
                      {states[index] === "done" && t("skillCenter.stepSucceeded")}
                      {states[index] === "failed" && t("skillCenter.stepFailed")}
                      {states[index] === "pending" && t("skillCenter.stepPending")}
                    </span>
                  </li>
                ))}
              </ol>
              {states[stepIndex] === "running" && <p>{t("skillCenter.panel.slowHint")}</p>}
              {states[stepIndex] === "review" && (
                <section>
                  <textarea ref={reviewRef} rows={14} spellCheck={false}
                    defaultValue={outputs[stepIndex]} key={stepIndex}
                    aria-label={t("skillCenter.panel.reviewing")} style={{ width: "100%" }} />
                  <div className="cw-skill-center-row">
                    <button type="button" className="cw-skill-center-run" onClick={confirmReview}>
                      {t("skillCenter.panel.confirmWrite")}
                    </button>
                    <button type="button" onClick={() => void runStep(stepIndex)}>
                      {t("skillCenter.panel.regenerate")}
                    </button>
                  </div>
                </section>
              )}
              {states[stepIndex] === "failed" && (
                <button type="button" className="cw-skill-center-run"
                  onClick={() => void runStep(stepIndex)}>
                  {t("skillCenter.panel.retryStep")}
                </button>
              )}
              {finished && <p>{t("skillCenter.panel.finished")}</p>}
              {error && <p className="cw-skill-center-error" role="alert">{error}</p>}
            </div>
          </article>
        </>
      )}
    </>
  ) : null;

  return { extraSkills, session, start, element, running: states.includes("running") };
}
