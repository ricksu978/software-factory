// A program PBI 418's scenarios start in the BFF's place: it neither listens on any port nor exits until it's stopped.
console.log("the stand-in BFF started, and won't listen on any port");
setInterval(() => {}, 60_000);
