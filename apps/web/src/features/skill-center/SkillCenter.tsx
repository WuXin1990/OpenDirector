import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/types";
import {
  PIPELINE_STEP_NAMES,
  SUITE_CATEGORIES,
  SkillCenterError,
  XINGE_API_KEYS_URL,
  errorMessageKey,
  fetchAnnouncements,
  fetchEntitlements,
  fetchKeyStatus,
  fetchMe,
  DEFAULT_CHAT_MODEL,
  fetchSuites,
  filterChatModels,
  filterSuites,
  isSuiteUnlocked,
  loadStoredApiKey,
  loadStoredToken,
  login,
  redeemCode,
  register,
  runShortDrama,
  storeApiKey,
  storeToken,
  testApiKey,
  type RunResult,
  type SkillUser,
  type Suite,
  type SkillMode,
  type SuiteCategory,
} from "./api";
import "./skill-center.css";

/**
 * XinGe Skill Center dialog: account, suite catalog (search + categories),
 * redeem codes, XinGeAPI key configuration, and the five-step short-drama
 * pipeline. Text inputs are uncontrolled (refs) so typing never re-renders
 * the dialog or the canvas behind it.
 */

const SuiteGrid = memo(function SuiteGrid({ suites, entitlements, allUnlocked, selectedSuite, onSelect }: {
  suites: Suite[];
  entitlements: string[];
  allUnlocked: boolean;
  selectedSuite: string;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  if (!suites.length) return <p className="cw-skill-center-hint">{t("skillCenter.noSuites")}</p>;
  return (
    <div className="cw-skill-center-grid">
      {suites.map((suite) => {
        const unlocked = isSuiteUnlocked(suite, entitlements, allUnlocked);
        return (
          <button key={suite.id} type="button"
            className={`cw-skill-center-suite${suite.id === selectedSuite ? " is-selected" : ""}`}
            aria-pressed={suite.id === selectedSuite}
            onClick={() => onSelect(suite.id)}>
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
  );
});

export const SkillCenter = memo(function SkillCenter({ onClose, onPlaceToCanvas, onLaunch }: {
  onClose: () => void;
  onPlaceToCanvas?: (title: string, text: string, index: number) => void;
  onLaunch?: (launch: { suiteId: string; suiteName: string; model: string; mode: SkillMode }) => void;
}) {
  const t = useT();
  const [token, setToken] = useState(loadStoredToken);
  const [user, setUser] = useState<SkillUser | null>(null);
  const [suites, setSuites] = useState<Suite[]>([]);
  const [suitesLoaded, setSuitesLoaded] = useState(false);
  const [allPriceYuan, setAllPriceYuan] = useState(399);
  const [entitlements, setEntitlements] = useState<string[]>([]);
  const [allUnlocked, setAllUnlocked] = useState(false);
  const [selectedSuite, setSelectedSuite] = useState("base");
  const [category, setCategory] = useState<SuiteCategory>("all");
  const [query, setQuery] = useState("");
  const [announcements, setAnnouncements] = useState<Array<{ title?: string; body?: string }>>([]);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [run, setRun] = useState<RunResult | null>(null);
  const [copiedStep, setCopiedStep] = useState("");
  const [savedKey, setSavedKey] = useState<{ configured: boolean; models: string[] }>({ configured: false, models: [] });
  const [keyModels, setKeyModels] = useState<string[]>([]);
  const [keyTested, setKeyTested] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [useManualKey, setUseManualKey] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const redeemRef = useRef<HTMLInputElement>(null);
  const apiKeyRef = useRef<HTMLInputElement>(null);
  const [selectedModel, setSelectedModel] = useState("");
  const [mode, setMode] = useState<SkillMode>("review");
  const [modelOpen, setModelOpen] = useState(false);
  const modelBoxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const searchTimerRef = useRef<number>(0);

  const showError = useCallback((reason: unknown) => {
    if (reason instanceof SkillCenterError) {
      const key = errorMessageKey(reason.code) as MessageKey;
      setError(key === "skillCenter.error.generic"
        ? t(key, { reason: reason.message })
        : key === "skillCenter.error.network" && reason.message && reason.message !== "network"
          ? reason.message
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
        const [catalog, notices, keyStatus] = await Promise.all([
          fetchSuites(),
          fetchAnnouncements().catch(() => []),
          fetchKeyStatus().catch(() => ({ configured: false, models: [] as string[] })),
        ]);
        if (!active) return;
        setSuites(catalog.suites || []);
        if (catalog.cached) setNotice(t("skillCenter.notice.cachedCatalog"));
        setAllPriceYuan(catalog.allPriceYuan || 399);
        setAnnouncements(notices);
        setSavedKey(keyStatus);
        if (keyStatus.configured) setKeyModels(filterChatModels(keyStatus.models));
      } catch (reason) {
        if (active) showError(reason);
      } finally {
        if (active) setSuitesLoaded(true);
      }
    })();
    return () => { active = false; };
  }, [showError, t]);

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
    const onPointer = (event: MouseEvent) => {
      if (modelBoxRef.current && !modelBoxRef.current.contains(event.target as Node)) {
        setModelOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [onClose]);

  const authenticate = async (mode: "login" | "register") => {
    setBusy(mode);
    setError("");
    setNotice("");
    try {
      const email = (emailRef.current?.value || "").trim();
      const password = passwordRef.current?.value || "";
      const result = mode === "login"
        ? await login(email, password)
        : await register(email, password);
      storeToken(result.token);
      setToken(result.token);
      setUser(result.user);
      if (passwordRef.current) passwordRef.current.value = "";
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
    const code = (redeemRef.current?.value || "").trim();
    if (!code) return;
    setBusy("redeem");
    setError("");
    setNotice("");
    try {
      await redeemCode(token, code);
      if (redeemRef.current) redeemRef.current.value = "";
      await refreshEntitlements(token);
      setNotice(t("skillCenter.redeemSuccess"));
    } catch (reason) {
      showError(reason);
    } finally {
      setBusy("");
    }
  };

  const manualKey = () => (apiKeyRef.current?.value || "").trim();
  const hasKey = savedKey.configured && !useManualKey ? true : Boolean(loadStoredApiKey());

  const testKey = async () => {
    setBusy("testKey");
    setError("");
    setNotice("");
    setKeyTested(false);
    try {
      const key = useManualKey || !savedKey.configured ? manualKey() : "";
      const result = await testApiKey(key);
      const chatModels = filterChatModels(result.models);
      setKeyModels(chatModels);
      setKeyTested(true);
      if (key) storeApiKey(key);
      setNotice(t("skillCenter.keyTestOk", { count: chatModels.length }));
    } catch (reason) {
      showError(reason);
    } finally {
      setBusy("");
    }
  };

  const clearKey = () => {
    storeApiKey("");
    if (apiKeyRef.current) apiKeyRef.current.value = "";
    setKeyTested(false);
    setNotice(t("skillCenter.keyCleared"));
  };

  const selected = suites.find((suite) => suite.id === selectedSuite);
  const selectedUnlocked = selected ? isSuiteUnlocked(selected, entitlements, allUnlocked) : false;
  const visibleSuites = useMemo(
    () => filterSuites(suites, category, query, entitlements, allUnlocked),
    [suites, category, query, entitlements, allUnlocked],
  );

  const startRun = async () => {
    setError("");
    setNotice("");
    if (!token || !user) { setError(t("skillCenter.error.loginRequired")); return; }
    if (!selectedUnlocked) { setError(t("skillCenter.error.suiteLocked")); return; }
    const key = useManualKey || !savedKey.configured ? manualKey() : "";
    if (!savedKey.configured && !key) { setError(t("skillCenter.error.apiKeyRequired")); return; }
    if (key) storeApiKey(key);
    setBusy("run");
    setRun({ id: "", status: "running", steps: [] });
    try {
      const result = await runShortDrama(token, {
        text: inputRef.current?.value || "",
        suiteId: selectedSuite,
        apiKey: key || undefined,
        model: selectedModel || undefined,
      });
      setRun(result);
    } catch (reason) {
      setRun(null);
      showError(reason);
    } finally {
      setBusy("");
    }
  };

  const launch = () => {
    setError("");
    if (!token || !user) { setError(t("skillCenter.error.loginRequired")); return; }
    if (!selectedUnlocked) { setError(t("skillCenter.error.suiteLocked")); return; }
    const key = useManualKey || !savedKey.configured ? manualKey() : "";
    if (!savedKey.configured && !key) { setError(t("skillCenter.error.apiKeyRequired")); return; }
    if (key) storeApiKey(key);
    onLaunch?.({ suiteId: selectedSuite, suiteName: selected?.name || selectedSuite,
      model: selectedModel, mode });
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

  const showManualKey = !savedKey.configured || useManualKey;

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
                <input ref={emailRef} type="email" autoComplete="email" spellCheck={false} autoCorrect="off" autoCapitalize="none" placeholder={t("skillCenter.email")}
                  aria-label={t("skillCenter.email")} />
                <input ref={passwordRef} type="password" autoComplete="current-password" spellCheck={false} autoCorrect="off" autoCapitalize="none"
                  placeholder={t("skillCenter.password")} aria-label={t("skillCenter.password")} />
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
          <div className="cw-skill-center-toolbar">
            <div className="cw-skill-center-categories" role="group" aria-label={t("skillCenter.categories")}>
              {SUITE_CATEGORIES.map((item) => (
                <button key={item} type="button" aria-pressed={category === item}
                  className={category === item ? "is-active" : ""}
                  onClick={() => setCategory(item)}>
                  {t(`skillCenter.category.${item}` as MessageKey)}
                </button>
              ))}
            </div>
            <input type="search" defaultValue="" spellCheck={false} autoCorrect="off" autoCapitalize="none"
              placeholder={t("skillCenter.searchSuites")}
              aria-label={t("skillCenter.searchSuites")}
              onChange={(event) => {
                const value = event.target.value;
                window.clearTimeout(searchTimerRef.current);
                searchTimerRef.current = window.setTimeout(() => setQuery(value), 180);
              }} />
          </div>
          {!suitesLoaded
            ? <p className="cw-skill-center-hint">{t("skillCenter.loading")}</p>
            : (
              <SuiteGrid suites={visibleSuites} entitlements={entitlements}
                allUnlocked={allUnlocked} selectedSuite={selectedSuite}
                onSelect={setSelectedSuite} />
            )}
          <div className="cw-skill-center-row">
            <input ref={redeemRef} spellCheck={false} autoCorrect="off" autoCapitalize="none" placeholder={t("skillCenter.redeemPlaceholder")}
              aria-label={t("skillCenter.redeem")} />
            <button type="button" disabled={Boolean(busy)} onClick={() => void redeem()}>
              {t("skillCenter.redeemButton")}
            </button>
          </div>
        </section>

        <section className="cw-skill-center-section cw-skill-center-keybox">
          <h3>{t("skillCenter.apiKey")}</h3>
          <p className="cw-skill-center-hint">{t("skillCenter.apiKeyHint")}</p>
          {savedKey.configured && !useManualKey ? (
            <div className="cw-skill-center-row">
              <span className="cw-skill-center-keyok">{t("skillCenter.keyFromSettings")}</span>
              <button type="button" onClick={() => setUseManualKey(true)}>{t("skillCenter.useOtherKey")}</button>
            </div>
          ) : null}
          {showManualKey && (
            <div className="cw-skill-center-row">
              <input ref={apiKeyRef} type={showKey ? "text" : "password"}
                defaultValue={loadStoredApiKey()} autoComplete="off" spellCheck={false}
                placeholder={t("skillCenter.apiKeyPlaceholder")} aria-label={t("skillCenter.apiKey")} />
              <button type="button" onClick={() => setShowKey(!showKey)}>
                {showKey ? t("skillCenter.hideKey") : t("skillCenter.showKey")}
              </button>
              <button type="button" onClick={clearKey}>{t("skillCenter.clearKey")}</button>
              {savedKey.configured && (
                <button type="button" onClick={() => setUseManualKey(false)}>{t("skillCenter.useSavedKey")}</button>
              )}
            </div>
          )}
          <div className="cw-skill-center-row">
            <span className="cw-skill-center-model-label">{t("skillCenter.model")}</span>
            <div className="cw-skill-center-modelbox" ref={modelBoxRef}>
              <button type="button" className="cw-skill-center-modelbtn"
                aria-haspopup="listbox" aria-expanded={modelOpen}
                aria-label={t("skillCenter.model")}
                onClick={() => setModelOpen(!modelOpen)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setModelOpen(false);
                }}>
                <span>{selectedModel || t("skillCenter.modelDefault")}</span>
                <span aria-hidden="true" className="cw-skill-center-modelcaret">▾</span>
              </button>
              {modelOpen && (
                <ul className="cw-skill-center-modellist" role="listbox"
                  aria-label={t("skillCenter.model")}>
                  <li role="option" aria-selected={selectedModel === ""}>
                    <button type="button"
                      className={selectedModel === "" ? "is-selected" : ""}
                      onClick={() => { setSelectedModel(""); setModelOpen(false); }}>
                      {t("skillCenter.modelDefault")}
                    </button>
                  </li>
                  {keyModels.map((item) => (
                    <li key={item} role="option" aria-selected={selectedModel === item}>
                      <button type="button"
                        className={selectedModel === item ? "is-selected" : ""}
                        onClick={() => { setSelectedModel(item); setModelOpen(false); }}>
                        {item}
                        {item === DEFAULT_CHAT_MODEL && (
                          <span className="cw-skill-center-modelbadge">
                            {t("skillCenter.modelRecommended")}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <button type="button" disabled={busy === "testKey"} onClick={() => void testKey()}>
              {busy === "testKey" ? t("skillCenter.testingKey") : t("skillCenter.testKey")}
            </button>
            {keyTested && <span className="cw-skill-center-keyok">{t("skillCenter.keyTested")}</span>}
            <a className="cw-skill-center-link" href={XINGE_API_KEYS_URL} target="_blank" rel="noopener noreferrer">
              {t("skillCenter.getKey")}
            </a>
          </div>
          {!hasKey && !savedKey.configured && (
            <p className="cw-skill-center-hint">{t("skillCenter.keyMissingHint")}</p>
          )}
        </section>

        <section className="cw-skill-center-section">
          <h3>{t("skillCenter.mode")}</h3>
          <div className="cw-skill-center-row" role="group" aria-label={t("skillCenter.mode")}>
            <button type="button" aria-pressed={mode === "review"}
              className={mode === "review" ? "is-active" : ""} onClick={() => setMode("review")}>
              {t("skillCenter.modeReview")}
            </button>
            <button type="button" aria-pressed={mode === "auto"}
              className={mode === "auto" ? "is-active" : ""} onClick={() => setMode("auto")}>
              {t("skillCenter.modeAuto")}
            </button>
          </div>
          <p className="cw-skill-center-hint">{t("skillCenter.launchHint")}</p>
          <button type="button" className="cw-skill-center-run" onClick={launch}>
            {t("skillCenter.launch")}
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
});
