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
	"syscall"
	"time"
	"unsafe"

	"tailscale.com/envknob"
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
	return s.recErr(nil)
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
	ln, err := s.s.ListenTLS(C.GoString(network), C.GoString(addr))
	if err != nil {
		return s.recErr(err)
	}
	return serveListener(s, ln, listenerOut)
}

// TsnetLogPipe routes this server's logs to a new socketpair and writes the
// reading end to *fdOut. Each line starts with "D " (tsnet.Server.Logf, backend
// detail) or "U " (tsnet.Server.UserLogf, e.g. the interactive login URL).
// Call before the server starts.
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
	write := func(prefix string) func(string, ...any) {
		return func(format string, args ...any) {
			line := prefix + strings.ReplaceAll(fmt.Sprintf(format, args...), "\n", " ") + "\n"
			syscall.Write(w, []byte(line)) // dropped once the reader closes
		}
	}
	s.s.Logf = write("D ")
	s.s.UserLogf = write("U ")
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
