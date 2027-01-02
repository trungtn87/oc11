import React, { lazy } from "react";
import ReactDOM from "react-dom/client";
import { ConfigProvider } from "antd";
import "antd/dist/reset.css";
import ModuleBoundary from "./ModuleBoundary";
import { SessionGate } from "./SessionGate";
import "./styles.css";

const mode = new URLSearchParams(window.location.search).get("mode");
// The body flag also covers dialogs rendered outside the app root.
document.body.classList.toggle("oc11-pos-mode", mode === "pos");
const App = mode === "pos" ? lazy(() => import("./PosApp")) : lazy(() => import("./App"));

// Dialog buttons move while a dialog zooms in, so a quick click can miss. Honour the
// system setting for people who turned motion off. The app themes inherit this token.
const motion = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <SessionGate pos={mode === "pos"}>
    <React.StrictMode><ConfigProvider theme={{ token: { motion } }}><ModuleBoundary><App /></ModuleBoundary></ConfigProvider></React.StrictMode>
  </SessionGate>
);
