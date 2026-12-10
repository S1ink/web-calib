import { mount } from "svelte";
import "../app.css";
import SpikeApp from "./SpikeApp.svelte";

mount(SpikeApp, { target: document.getElementById("app")! });
