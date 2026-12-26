// #1409: a cell stops a command's processes by their process group. A command reaches its time limit rarely, so the
// worker says how it's stopped as it starts. Cells run in Linux containers, whatever platform the worker is on.
export const line =
  "worker: a command past its time limit is stopped with every process it started, by its process group in the cell's Linux container (#1409)";
