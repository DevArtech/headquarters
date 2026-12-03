// Import this FIRST in a program's entry file: it loads HQ's .env files before any module reads a setting at import time
// (the tailnet name behind the credential hosts, the gate's name). ES modules run in import order.
import { loadHqEnv } from "./env.js";

loadHqEnv();
