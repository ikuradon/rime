export const jobProtocol: 1 | 2 = import.meta.env?.["VITE_RIME_JOB_PROTOCOL"] === "2" ? 2 : 1;
