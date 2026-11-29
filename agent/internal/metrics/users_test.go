// Tests for the "users" part of the agent's report (newUsers in slow.go):
// what the engine, dashboard and Android app receive about signed-in sessions.

package metrics

import (
	"encoding/json"
	"strings"
	"testing"
)

// Nobody signed in (the usual state of a headless Linux server) must be sent
// as an empty list, not null. Clients expect a list; the Android app's
// endpoint screen crashed when it got null.
func TestNewUsersNobodySignedInIsEmptyList(t *testing.T) {
	out, err := json.Marshal(newUsers(nil, false))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"sessions":[]`) || strings.Contains(string(out), "null") {
		t.Fatalf("want an empty sessions list, got %s", out)
	}
	if !strings.Contains(string(out), `"count":0`) {
		t.Fatalf("want count 0, got %s", out)
	}
}

// Signed-in sessions are passed through unchanged, with the right count.
func TestNewUsersKeepsSessions(t *testing.T) {
	u := newUsers([]Session{{User: "alice"}, {User: "bob"}}, true)
	if u.Count != 2 || len(u.Sessions) != 2 || u.Sessions[0].User != "alice" || !u.Detail {
		t.Fatalf("unexpected users: %+v", u)
	}
}
