//go:build integration && !race

package app_test

// raceEnabled: the race detector slows the server several times over — timing budgets are
// logged, not enforced.
const raceEnabled = false
