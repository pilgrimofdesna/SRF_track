// Keeps the recorder's clock running while its tab is in the background (timers there get throttled).
setInterval(function () { postMessage(0); }, 250);
