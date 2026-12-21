// tsnet-node additions to the libtailscale C API.
// SPDX-License-Identifier: BSD-3-Clause

package main

//#include <errno.h>
//#include <stdlib.h>
import "C"

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"tailscale.com/envknob"
	"tailscale.com/types/logger"
)

// TsnetSetAdvertiseTags sets tsnet.Server.AdvertiseTags from a comma-separated
// list ("tag:a,tag:b"). Call before the server starts.
//
//export TsnetSetAdvertiseTags
func TsnetSetAdvertiseTags(sd C.int, csv *C.char) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	var tags []string
	for _, t := range strings.Split(C.GoString(csv), ",") {
		if t = strings.TrimSpace(t); t != "" {
			if !strings.HasPrefix(t, "tag:") {
				return s.recErr(fmt.Errorf("invalid tag %q: tags start with \"tag:\"", t))
			}
			tags = append(tags, t)
		}
	}
	s.s.AdvertiseTags = tags
	return 0
}

// TsnetWhoIs looks up a tailnet IP or IP:port with local.Client.WhoIs and
// writes the JSON of apitype.WhoIsResponse to *jsonOut. Free it with TsnetFree.
//
//export TsnetWhoIs
func TsnetWhoIs(sd C.int, addr *C.char, jsonOut **C.char) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	*jsonOut = nil
	s.started = true // LocalClient starts the server
	lc, err := s.s.LocalClient()
	if err != nil {
		return s.recErr(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	res, err := lc.WhoIs(ctx, C.GoString(addr))
	if err != nil {
		return s.recErr(err)
	}
	b, err := json.Marshal(res)
	if err != nil {
		return s.recErr(err)
	}
	*jsonOut = C.CString(string(b))
	// Don't touch s.lastErr on success: a concurrent failing call may be about to read it.
	return 0
}

// TsnetFree frees memory this library returned to the caller.
//
//export TsnetFree
func TsnetFree(p unsafe.Pointer) {
	C.free(p)
}

// TsnetListenTLS is TsnetListen over tsnet.Server.ListenTLS (HTTPS certs from
// the tailnet; needs MagicDNS and HTTPS enabled in the admin console).
//
//export TsnetListenTLS
func TsnetListenTLS(sd C.int, network, addr *C.char, listenerOut *C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	s.started = true // ListenTLS calls Up
	ln, err := s.s.ListenTLS(C.GoString(network), C.GoString(addr))
	if err != nil {
		return s.recErr(err)
	}
	return serveListener(s, ln, listenerOut)
}

// logLineMax caps one log line; longer lines are cut and end with "…".
const logLineMax = 16 << 10

// TsnetLogPipe routes this server's logs to a new socketpair and writes the
// reading end to *fdOut. Each line starts with "D " (tsnet.Server.Logf, backend
// detail) or "U " (tsnet.Server.UserLogf, e.g. the interactive login URL).
// Call before the server starts.
//
// Log calls never block: lines go through a buffered channel to one writer
// goroutine, and are dropped when the reader falls behind. tsnet logs while
// holding its own locks, and the reader is Node's event loop, which may be
// busy in a synchronous call into this library.
//
//export TsnetLogPipe
func TsnetLogPipe(sd C.int, fdOut *C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	fds, err := socketpair()
	if err != nil {
		return s.recErr(err)
	}
	w := fds[1]
	lines := make(chan []byte, 1024)
	var (
		mu     sync.Mutex
		closed bool
	)
	clean := strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ")
	emit := func(prefix string) logger.Logf {
		return func(format string, args ...any) {
			msg := clean.Replace(fmt.Sprintf(format, args...))
			if len(msg) > logLineMax {
				msg = msg[:logLineMax] + "…"
			}
			mu.Lock()
			defer mu.Unlock()
			if closed {
				return
			}
			select {
			case lines <- []byte(prefix + msg + "\n"):
			default: // reader is behind; drop rather than block tsnet
			}
		}
	}
	go func() {
		defer syscall.Close(w)
		for b := range lines {
			for len(b) > 0 {
				n, err := syscall.Write(w, b)
				if err == syscall.EINTR {
					continue
				}
				if err != nil {
					// Reader gone: drain the rest without writing.
					for range lines {
					}
					return
				}
				b = b[n:]
			}
		}
	}()
	s.s.Logf = emit("D ")
	s.s.UserLogf = emit("U ")
	s.closeLogs = func() {
		mu.Lock()
		defer mu.Unlock()
		if !closed {
			closed = true
			close(lines)
		}
	}
	*fdOut = C.int(fds[0])
	return 0
}

// TsnetSetNoLogsNoSupport turns off uploading logs to Tailscale's log service
// (TS_NO_LOGS_NO_SUPPORT). Process-wide; affects servers started afterwards.
//
//export TsnetSetNoLogsNoSupport
func TsnetSetNoLogsNoSupport() {
	envknob.SetNoLogsNoSupport()
}

func (s *server) cancelUps() {
	s.upMu.Lock()
	cancels := s.upCancels
	s.upCancels = nil
	s.upMu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

// TsnetCancelUp makes pending TsnetUp calls on this server return with an error.
// The server keeps running; call TsnetClose to stop it.
//
//export TsnetCancelUp
func TsnetCancelUp(sd C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	s.cancelUps()
	return 0
}
