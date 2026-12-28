import React, { lazy } from "react";
import ReactDOM from "react-dom/client";
import "antd/dist/reset.css";
import ModuleBoundary from "./ModuleBoundary";
import { SessionGate } from "./SessionGate";
import "./styles.css";

const mode = new URLSearchParams(window.location.search).get("mode");
// The body flag also covers dialogs rendered outside the app root.
document.body.classList.toggle("oc11-pos-mode", mode === "pos");
const App = mode === "pos" ? lazy(() => import("./PosApp")) : lazy(() => import("./App"));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <SessionGate pos={mode === "pos"}>
    <React.StrictMode><ModuleBoundary><App /></ModuleBoundary></React.StrictMode>
  </SessionGate>
);
