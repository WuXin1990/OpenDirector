import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/types";
import {
  PIPELINE_STEP_NAMES, SkillCenterError, clearSkillSession, errorMessageKey,
  loadStoredApiKey, loadStoredToken, projectTitleFromText, runSkillStep,
  type SkillSession,
} from "./api";
import "./skill-center.css";

/**
 * Right-side Skill conversation panel inside the canvas. The launcher
 * (SkillCenter) picks suite/model/mode and creates the project; this panel
 * guides the input, runs the five steps one by one with visible progress,
 * and either pauses for review before writing each step to the canvas
 * (review mode) or writes automatically (auto mode).
 */
type StepState = "pending" | "running" | "review" | "done" | "failed";

export function SkillRunPanel({ session, onPlaceToCanvas, onRenameProject, onClose }: {
  session: SkillSession;
  onPlaceToCanvas: (title: string, text: string, index: number) => void;
  onRenameProject?: (name: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [started, setStarted] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [states, setStates] = useState<StepState[]>(PIPELINE_STEP_NAMES.map(() => "pending"));
  const [outputs, setOutputs] = useState<string[]>(PIPELINE_STEP_NAMES.map(() => ""));
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [finished, setFinished] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const reviewRef = useRef<HTMLTextAreaElement>(null);
  const originalRef = useRef("");
  const outputsRef = useRef<string[]>(PIPELINE_STEP_NAMES.map(() => ""));
  const runningRef = useRef(false);

  useEffect(() => {
    if (!states.includes("running")) return;
    const startedAt = Date.now() - elapsed * 1000;
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [states]);

  const setState = (index: number, state: StepState) =>
    setStates((prev) => prev.map((s, i) => (i === index ? state : s)));

  const writeStep = (index: number, text: string) => {
    onPlaceToCanvas(t(`skillCenter.step.${PIPELINE_STEP_NAMES[index]}` as MessageKey), text, index);
    setState(index, "done");
  };

  const runStep = async (index: number): Promise<void> => {
    if (index >= PIPELINE_STEP_NAMES.length) { setFinished(true); return; }
    setStepIndex(index);
    setState(index, "running");
    setElapsed(0);
    setError("");
    runningRef.current = true;
    try {
      const previous = index === 0 ? "" : outputsRef.current[index - 1];
      const output = await runSkillStep(loadStoredToken(), {
        text: originalRef.current, suiteId: session.suiteId,
        step: PIPELINE_STEP_NAMES[index], previous,
        apiKey: loadStoredApiKey() || undefined,
        model: session.model || undefined,
      });
      outputsRef.current[index] = output;
      setOutputs([...outputsRef.current]);
      runningRef.current = false;
      if (session.mode === "auto") {
        writeStep(index, output);
        await runStep(index + 1);
      } else {
        setState(index, "review");
      }
    } catch (reason) {
      runningRef.current = false;
      setState(index, "failed");
      setError(reason instanceof SkillCenterError
        ? t(errorMessageKey(reason.code) as MessageKey, { reason: reason.message })
        : String(reason));
    }
  };

  const start = () => {
    const text = (inputRef.current?.value || "").trim();
    if (!text) { setError(t("skillCenter.panel.needInput")); return; }
    originalRef.current = text;
    setStarted(true);
    onRenameProject?.(projectTitleFromText(text, session.suiteName));
    void runStep(0);
  };

  const confirmReview = () => {
    const edited = reviewRef.current?.value ?? outputs[stepIndex];
    outputsRef.current[stepIndex] = edited;
    setOutputs([...outputsRef.current]);
    writeStep(stepIndex, edited);
    void runStep(stepIndex + 1);
  };

  const close = () => { clearSkillSession(); onClose(); };

  return (
    <aside className="cw-skill-panel" aria-label={t("skillCenter.title")}>
      <header>
        <div>
          <strong>{session.suiteName}</strong>
          <span>{session.model || t("skillCenter.modelDefault")} · {
            session.mode === "auto" ? t("skillCenter.modeAuto") : t("skillCenter.modeReview")}</span>
        </div>
        <button type="button" aria-label={t("skillCenter.close")} onClick={close}>×</button>
      </header>

      <div className="cw-skill-panel-body">
        <p className="cw-skill-panel-msg">{t("skillCenter.panel.guide")}</p>
        {!started && (
          <>
            <textarea ref={inputRef} rows={8} spellCheck={false}
              placeholder={t("skillCenter.inputPlaceholder")}
              aria-label={t("skillCenter.input")} />
            <button type="button" className="cw-skill-center-run" onClick={start}>
              {t("skillCenter.panel.start")}
            </button>
          </>
        )}
        {started && (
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
        )}
        {states[stepIndex] === "running" && (
          <p className="cw-skill-panel-msg">{t("skillCenter.panel.slowHint")}</p>
        )}
        {states[stepIndex] === "review" && (
          <section>
            <strong>{t(`skillCenter.step.${PIPELINE_STEP_NAMES[stepIndex]}` as MessageKey)}</strong>
            <textarea ref={reviewRef} rows={14} spellCheck={false}
              defaultValue={outputs[stepIndex]} key={stepIndex}
              aria-label={t("skillCenter.panel.reviewing")} />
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
        {finished && <p className="cw-skill-panel-msg">{t("skillCenter.panel.finished")}</p>}
        {error && <p className="cw-skill-center-error" role="alert">{error}</p>}
      </div>
    </aside>
  );
}
