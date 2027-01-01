import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/types";
import {
  PIPELINE_STEP_NAMES,
  SkillCenterError,
  XINGE_API_KEYS_URL,
  errorMessageKey,
  fetchAnnouncements,
  fetchEntitlements,
  fetchMe,
  fetchSuites,
  isSuiteUnlocked,
  loadStoredApiKey,
  loadStoredToken,
  login,
  redeemCode,
  register,
  runShortDrama,
  storeApiKey,
  storeToken,
  type RunResult,
  type SkillUser,
  type Suite,
} from "./api";
import "./skill-center.css";

/**
 * XinGe Skill Center dialog: account, suite unlocks (single ¥99 / all ¥399),
 * redeem codes, the user's own XinGeAPI key, and the five-step short-drama
 * pipeline. Results can be copied, exported, or placed on the canvas as
 * text nodes through the host-provided callback.
 */
export function SkillCenter({ onClose, onPlaceToCanvas }: {
  onClose: () => void;
  onPlaceToCanvas?: (title: string, text: string, index: number) => void;
}) {
  const t = useT();
  const [token, setToken] = useState(loadStoredToken);
  const [user, setUser] = useState<SkillUser | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [suites, setSuites] = useState<Suite[]>([]);
  const [allPriceYuan, setAllPriceYuan] = useState(399);
  const [entitlements, setEntitlements] = useState<string[]>([]);
  const [allUnlocked, setAllUnlocked] = useState(false);
  const [selectedSuite, setSelectedSuite] = useState("base");
  const [redeemInput, setRedeemInput] = useState("");
  const [apiKey, setApiKey] = useState(loadStoredApiKey);
  const [model, setModel] = useState("");
  const [inputText, setInputText] = useState("");
  const [announcements, setAnnouncements] = useState<Array<{ title?: string; body?: string }>>([]);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [run, setRun] = useState<RunResult | null>(null);
  const [copiedStep, setCopiedStep] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);

  const showError = useCallback((reason: unknown) => {
    if (reason instanceof SkillCenterError) {
      const key = errorMessageKey(reason.code) as MessageKey;
      setError(key === "skillCenter.error.generic"
        ? t(key, { reason: reason.message })
        : t(key));
      if (reason.code === "unauthorized") {
        setToken("");
        storeToken("");
        setUser(null);
      }
    } else {
      setError(t("skillCenter.error.generic", { reason: String(reason) }));
    }
  }, [t]);

  const refreshEntitlements = useCallback(async (activeToken: string) => {
    const data = await fetchEntitlements(activeToken);
    setEntitlements(data.entitlements || []);
    setAllUnlocked(Boolean(data.all));
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [catalog, notices] = await Promise.all([fetchSuites(), fetchAnnouncements().catch(() => [])]);
        if (!active) return;
        setSuites(catalog.suites || []);
        setAllPriceYuan(catalog.allPriceYuan || 399);
        setAnnouncements(notices);
      } catch (reason) {
        if (active) showError(reason);
      }
    })();
    return () => { active = false; };
  }, [showError]);

  useEffect(() => {
    if (!token) return;
    let active = true;
    void (async () => {
      try {
        const [me] = await Promise.all([fetchMe(token), refreshEntitlements(token)]);
        if (active) setUser(me);
      } catch (reason) {
        if (active) showError(reason);
      }
    })();
    return () => { active = false; };
  }, [token, refreshEntitlements, showError]);

  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const authenticate = async (mode: "login" | "register") => {
    setBusy(mode);
    setError("");
    setNotice("");
    try {
      const result = mode === "login"
        ? await login(email.trim(), password)
        : await register(email.trim(), password);
      storeToken(result.token);
      setToken(result.token);
      setUser(result.user);
      setPassword("");
    } catch (reason) {
      showError(reason);
    } finally {
      setBusy("");
    }
  };

  const logout = () => {
    storeToken("");
    setToken("");
    setUser(null);
    setEntitlements([]);
    setAllUnlocked(false);
  };

  const redeem = async () => {
    if (!token) { setError(t("skillCenter.error.loginRequired")); return; }
    setBusy("redeem");
    setError("");
    setNotice("");
    try {
      await redeemCode(token, redeemInput.trim());
      setRedeemInput("");
      await refreshEntitlements(token);
      setNotice(t("skillCenter.redeemSuccess"));
    } catch (reason) {
      showError(reason);
    } finally {
      setBusy("");
    }
  };

  const selected = suites.find((suite) => suite.id === selectedSuite);
  const selectedUnlocked = selected ? isSuiteUnlocked(selected, entitlements, allUnlocked) : false;

  const startRun = async () => {
    setError("");
    setNotice("");
    if (!token || !user) { setError(t("skillCenter.error.loginRequired")); return; }
    if (!selectedUnlocked) { setError(t("skillCenter.error.suiteLocked")); return; }
    if (!apiKey.trim()) { setError(t("skillCenter.error.apiKeyRequired")); return; }
    setBusy("run");
    setRun({ id: "", status: "running", steps: [] });
    try {
      const result = await runShortDrama(token, {
        text: inputText,
        suiteId: selectedSuite,
        apiKey: apiKey.trim(),
        model: model.trim() || undefined,
      });
      setRun(result);
    } catch (reason) {
      setRun(null);
      showError(reason);
    } finally {
      setBusy("");
    }
  };

  const stepOutputs = run?.output?.stepOutputs || {};
  const hasResults = PIPELINE_STEP_NAMES.some((name) => stepOutputs[name]);

  const copyStep = async (name: string) => {
    try {
      await navigator.clipboard.writeText(stepOutputs[name] || "");
      setCopiedStep(name);
    } catch { /* clipboard unavailable */ }
  };

  const exportResults = () => {
    const text = PIPELINE_STEP_NAMES
      .filter((name) => stepOutputs[name])
      .map((name) => `## ${t(`skillCenter.step.${name}` as MessageKey)}\n\n${stepOutputs[name]}`)
      .join("\n\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "xinge-skill-result.txt";
    link.click();
    URL.revokeObjectURL(url);
  };

  const placeAll = () => {
    if (!onPlaceToCanvas) return;
    PIPELINE_STEP_NAMES.forEach((name, index) => {
      if (stepOutputs[name]) {
        onPlaceToCanvas(t(`skillCenter.step.${name}` as MessageKey), stepOutputs[name], index);
      }
    });
    setNotice(t("skillCenter.placedToCanvas"));
  };

  const stepStatus = (name: string): string => {
    const step = run?.steps?.find((item) => item.name === name);
    if (step) return step.status;
    if (busy === "run") return "running";
    return "pending";
  };

  return (
    <div className="cw-skill-center-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="cw-skill-center" role="dialog" aria-modal="true" aria-label={t("skillCenter.title")}
        ref={dialogRef} tabIndex={-1}>
        <header className="cw-skill-center-header">
          <div>
            <h2>{t("skillCenter.title")}</h2>
            <p>{t("skillCenter.subtitle")}</p>
          </div>
          <button type="button" className="cw-skill-center-close" aria-label={t("skillCenter.close")} onClick={onClose}>×</button>
        </header>

        {announcements.length > 0 && (
          <section className="cw-skill-center-announcement">
            <strong>{t("skillCenter.announcement")}</strong>
            {announcements.map((item, index) => (
              <p key={index}>{item.title ? `${item.title}：` : ""}{item.body || ""}</p>
            ))}
          </section>
        )}

        {error && <p className="cw-skill-center-error" role="alert">{error}</p>}
        {notice && <p className="cw-skill-center-notice" role="status">{notice}</p>}

        <section className="cw-skill-center-section">
          <h3>{t("skillCenter.account")}</h3>
          {user ? (
            <div className="cw-skill-center-row">
              <span>{t("skillCenter.loggedInAs", { email: user.email })}{allUnlocked ? ` · ${t("skillCenter.allUnlocked")}` : ""}</span>
              <button type="button" onClick={logout}>{t("skillCenter.logout")}</button>
            </div>
          ) : (
            <>
              <p className="cw-skill-center-hint">{t("skillCenter.loginHint")}</p>
              <div className="cw-skill-center-row">
                <input type="email" value={email} placeholder={t("skillCenter.email")}
                  aria-label={t("skillCenter.email")} onChange={(event) => setEmail(event.target.value)} />
                <input type="password" value={password} placeholder={t("skillCenter.password")}
                  aria-label={t("skillCenter.password")} onChange={(event) => setPassword(event.target.value)} />
                <button type="button" disabled={Boolean(busy)} onClick={() => void authenticate("login")}>{t("skillCenter.login")}</button>
                <button type="button" disabled={Boolean(busy)} onClick={() => void authenticate("register")}>{t("skillCenter.register")}</button>
              </div>
            </>
          )}
        </section>

        <section className="cw-skill-center-section">
          <h3>{t("skillCenter.suites")}</h3>
          <p className="cw-skill-center-hint">
            {t("skillCenter.suitesHint", { single: 99, all: allPriceYuan })}
          </p>
          {suites.length === 0
            ? <p className="cw-skill-center-hint">{t("skillCenter.loading")}</p>
            : (
              <div className="cw-skill-center-grid">
                {suites.map((suite) => {
                  const unlocked = isSuiteUnlocked(suite, entitlements, allUnlocked);
                  return (
                    <button key={suite.id} type="button"
                      className={`cw-skill-center-suite${suite.id === selectedSuite ? " is-selected" : ""}`}
                      aria-pressed={suite.id === selectedSuite}
                      onClick={() => setSelectedSuite(suite.id)}>
                      <span className="cw-skill-center-suite-name">{suite.name}</span>
                      <span className="cw-skill-center-suite-state">
                        {suite.free ? t("skillCenter.free")
                          : unlocked ? t("skillCenter.unlocked")
                          : t("skillCenter.locked", { price: suite.priceYuan })}
                        {suite.id === selectedSuite ? ` · ${t("skillCenter.selected")}` : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          <div className="cw-skill-center-row">
            <input value={redeemInput} placeholder={t("skillCenter.redeemPlaceholder")}
              aria-label={t("skillCenter.redeem")} onChange={(event) => setRedeemInput(event.target.value)} />
            <button type="button" disabled={Boolean(busy) || !redeemInput.trim()} onClick={() => void redeem()}>
              {t("skillCenter.redeemButton")}
            </button>
          </div>
        </section>

        <section className="cw-skill-center-section">
          <h3>{t("skillCenter.apiKey")}</h3>
          <p className="cw-skill-center-hint">{t("skillCenter.apiKeyHint")}</p>
          <div className="cw-skill-center-row">
            <input type="password" value={apiKey} placeholder={t("skillCenter.apiKeyPlaceholder")}
              aria-label={t("skillCenter.apiKey")}
              onChange={(event) => { setApiKey(event.target.value); storeApiKey(event.target.value.trim()); }} />
            <input value={model} placeholder={t("skillCenter.modelPlaceholder")}
              aria-label={t("skillCenter.model")} onChange={(event) => setModel(event.target.value)} />
            <a className="cw-skill-center-link" href={XINGE_API_KEYS_URL} target="_blank" rel="noopener noreferrer">
              {t("skillCenter.getKey")}
            </a>
          </div>
        </section>

        <section className="cw-skill-center-section">
          <h3>{t("skillCenter.input")}</h3>
          <textarea value={inputText} rows={7} placeholder={t("skillCenter.inputPlaceholder")}
            aria-label={t("skillCenter.input")} onChange={(event) => setInputText(event.target.value)} />
          <p className="cw-skill-center-hint">{t("skillCenter.runHint")}</p>
          <button type="button" className="cw-skill-center-run" disabled={busy === "run" || !inputText.trim()}
            onClick={() => void startRun()}>
            {busy === "run" ? t("skillCenter.running") : t("skillCenter.run")}
          </button>
        </section>

        {(busy === "run" || run) && (
          <section className="cw-skill-center-section">
            <h3>{t("skillCenter.progress")}</h3>
            <ol className="cw-skill-center-steps">
              {PIPELINE_STEP_NAMES.map((name) => {
                const status = stepStatus(name);
                return (
                  <li key={name} data-status={status}>
                    <span>{t(`skillCenter.step.${name}` as MessageKey)}</span>
                    <span>{status === "succeeded" ? t("skillCenter.stepSucceeded")
                      : status === "failed" ? t("skillCenter.stepFailed")
                      : status === "running" ? t("skillCenter.stepRunning")
                      : t("skillCenter.stepPending")}</span>
                  </li>
                );
              })}
            </ol>
          </section>
        )}

        {hasResults && (
          <section className="cw-skill-center-section">
            <div className="cw-skill-center-row">
              <h3>{t("skillCenter.results")}</h3>
              <button type="button" onClick={exportResults}>{t("skillCenter.export")}</button>
              {onPlaceToCanvas && (
                <button type="button" onClick={placeAll}>{t("skillCenter.placeToCanvas")}</button>
              )}
            </div>
            {PIPELINE_STEP_NAMES.filter((name) => stepOutputs[name]).map((name) => (
              <article key={name} className="cw-skill-center-result">
                <header>
                  <strong>{t(`skillCenter.step.${name}` as MessageKey)}</strong>
                  <button type="button" onClick={() => void copyStep(name)}>
                    {copiedStep === name ? t("skillCenter.copied") : t("skillCenter.copy")}
                  </button>
                </header>
                <pre>{stepOutputs[name]}</pre>
              </article>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
