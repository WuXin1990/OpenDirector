import { useT } from "../../i18n/I18nProvider";
import { isXinGeApiConnection, XINGE_API_KEYS_URL } from "./xingeApi";

/**
 * Register / get-an-API-key entry shown next to the API Key input whenever
 * the XinGe API preset is selected (first-run setup, model service settings,
 * and chat/image/video service configuration all share this component).
 * Opens the fixed keys page in the system browser; renders nothing for
 * third-party or no-key connections.
 */
export function XinGeApiKeyHelp({
  url,
  authMode,
}: {
  url: string | undefined;
  authMode?: string;
}) {
  const t = useT();
  if (!isXinGeApiConnection(url, authMode)) return null;
  return (
    <div className="cw-xingeapi-key-help">
      <a
        className="cw-xingeapi-key-button"
        href={XINGE_API_KEYS_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("models.service.xingeapiGetKey")}
      </a>
      <ol className="cw-xingeapi-key-steps">
        <li>{t("models.service.xingeapiStepRegister")}</li>
        <li>{t("models.service.xingeapiStepCreate")}</li>
        <li>{t("models.service.xingeapiStepPaste")}</li>
      </ol>
    </div>
  );
}
