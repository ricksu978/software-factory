// A program PBI 466's scenarios start in the egress proxy's place: it writes PBI_466_OUT to its output and PBI_466_ERR
// to its error output, each when set, and exits with code PBI_466_CODE, without listening on any port.
if (process.env.PBI_466_OUT) process.stdout.write(`${process.env.PBI_466_OUT}\n`);
if (process.env.PBI_466_ERR) process.stderr.write(`${process.env.PBI_466_ERR}\n`);
process.exitCode = Number(process.env.PBI_466_CODE ?? 1);
