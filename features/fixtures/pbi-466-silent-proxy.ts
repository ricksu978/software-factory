// A program PBI 466's scenarios start in the egress proxy's place: it neither listens on any port nor exits until it's
// stopped.
console.log("the stand-in egress proxy started, and won't listen on any port");
setInterval(() => {}, 60_000);
