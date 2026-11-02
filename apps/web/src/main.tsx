import "./auth"; // first, so every API call that comes back 401 goes to /login
import React from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import { App } from "./App";
import { connect } from "./store";
import { applyOff, runDiag } from "./diag";
import { openLaunchLink, registerServiceWorker, watchPush } from "./push";

connect();
const params = new URLSearchParams(location.search);
if (params.get("off")) applyOff(params.get("off")!.split(","));
if (params.has("diag")) runDiag();
// phone notifications: the service worker, and the task or inbox a tapped notification opened this page on
registerServiceWorker();
watchPush();
openLaunchLink();
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
