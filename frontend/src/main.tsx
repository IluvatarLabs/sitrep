import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { FleetApp } from "./fleet/FleetApp";
import { withBase } from "./fleet/base";

// One frame for every view: the shell routes the Fleet, a session's page, History, Plans, Machines and Settings itself (route.ts).
const host = document.getElementById("root");
if (!host) throw new Error("The page has no #root element.");

// The service worker (public/sw.js) that shows a notice where `new Notification()` throws (attention.ts); browsers offer one
// only in a secure context.
if ("serviceWorker" in navigator) void navigator.serviceWorker.register(withBase("/sw.js"));

createRoot(host).render(
  <StrictMode>
    <FleetApp />
  </StrictMode>,
);
