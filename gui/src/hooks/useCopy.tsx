import { useState, useContext, useCallback } from "react";
import { IdeMessengerContext, IIdeMessenger } from "../context/IdeMessenger";
import { isJetBrains } from "../util";

export function copyToClipboard(
  messenger: Pick<IIdeMessenger, "post">,
  text: string,
) {
  if (isJetBrains()) messenger.post("copyText", { text });
  else void navigator.clipboard.writeText(text);
}

export default function useCopy(text: string | (() => string)) {
  const [copied, setCopied] = useState<boolean>(false);
  const ideMessenger = useContext(IdeMessengerContext);

  const copyText = useCallback(() => {
    copyToClipboard(ideMessenger, typeof text === "string" ? text : text());

    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [text, ideMessenger]);

  return { copied, copyText };
}
