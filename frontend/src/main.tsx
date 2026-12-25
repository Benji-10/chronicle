import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import "./styles.css";
import "./auth.css";
// KaTeX's fonts and styles — used by the live preview's $math$ widgets,
// the retouch review panel and the link-hover preview cards.
import "katex/dist/katex.min.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);

// Register the service worker in production builds so the app is installable
// as a PWA and its shell loads fast (spec v1.1 §5.6). API traffic is never
// cached; offline capture with synchronisation arrives in a later phase.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
