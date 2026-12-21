// fakecontrol runs Tailscale's in-process test control server plus a local
// DERP/STUN server on 127.0.0.1, prints the control URL, and waits.
// It lets the PoC bring tsnet nodes "up" without a real tailnet or auth key.
package main

import (
	"fmt"
	"net/http/httptest"
	"os"
	"os/signal"
	"testing"

	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

// fakeTB satisfies testing.TB outside of `go test` (same idea as libtailscale/tstestcontrol).
type fakeTB struct {
	*testing.T
	cleanups []func()
}

func (t *fakeTB) Cleanup(f func())          { t.cleanups = append(t.cleanups, f) }
func (t *fakeTB) Fatal(a ...any)            { fmt.Fprintln(os.Stderr, a...); os.Exit(1) }
func (t *fakeTB) Fatalf(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...); os.Exit(1) }
func (t *fakeTB) Logf(f string, a ...any)   {}
func (t *fakeTB) Log(a ...any)              {}
func (t *fakeTB) Helper()                   {}
func (t *fakeTB) Errorf(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) }
func (t *fakeTB) Error(a ...any)            { fmt.Fprintln(os.Stderr, a...) }
func (t *fakeTB) Failed() bool              { return false }
func (t *fakeTB) Name() string              { return "fakecontrol" }
func (t *fakeTB) TempDir() string           { d, _ := os.MkdirTemp("", "fc"); return d }

func main() {
	netns.SetEnabled(false)
	t := &fakeTB{}
	derpMap := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	control := &testcontrol.Server{
		DERPMap: derpMap,
		// Model tag assignment: a node that registers with RequestTags gets them.
		TagOwners:      map[string][]string{"tag:test": nil, "tag:agent-duet": nil},
		MagicDNSDomain: "tail-scale.ts.net",
		DNSConfig:      &tailcfg.DNSConfig{Proxied: true},
		Logf: func(f string, a ...any) {
			if os.Getenv("FC_VERBOSE") != "" {
				fmt.Fprintf(os.Stderr, f+"\n", a...)
			}
		}}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	fmt.Println(control.HTTPTestServer.URL)
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, os.Kill)
	<-ch
	control.HTTPTestServer.Close()
	for _, f := range t.cleanups {
		f()
	}
}
