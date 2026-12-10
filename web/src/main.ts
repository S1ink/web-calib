import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import ScreenTarget from "./components/ScreenTarget.svelte";
import { parseScreenHash } from "./lib/screen";

// "#screen=..." turns this device into a full-screen calibration target.
const board = parseScreenHash(location.hash);
const target = document.getElementById("app")!;
if (board) mount(ScreenTarget, { target, props: { board } });
else mount(App, { target });

window.addEventListener("hashchange", () => {
  if (!!parseScreenHash(location.hash) !== !!board) location.reload();
});
