//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

var pipeName = regexp.MustCompile(`^vscode-local-acp-[a-f0-9]{32}$`)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) != 2 || !pipeName.MatchString(args[1]) ||
		(args[0] != "listen" && args[0] != "connect" && args[0] != "check-acl") {
		fmt.Fprintln(os.Stderr, "Usage: WindowsPipe (listen|connect|check-acl) vscode-local-acp-<32 lowercase hex digits>")
		return 2
	}
	err := runPipe(args[0], `\\.\pipe\`+args[1])
	switch {
	case err == nil:
		return 0
	case errors.Is(err, context.DeadlineExceeded):
		fmt.Fprintln(os.Stderr, "VS Code Local ACP is unavailable. Open the configured workspace and run Local ACP: Start Bridge.")
	default:
		fmt.Fprintln(os.Stderr, "IPC failed.")
	}
	return 1
}

func runPipe(mode, path string) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	sid := user.User.Sid.String()
	security, err := windows.SecurityDescriptorFromString("O:" + sid + "D:P(A;;FA;;;" + sid + ")")
	if err != nil {
		return err
	}
	if mode == "connect" {
		return connect(path, security)
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	attributes := windows.SecurityAttributes{SecurityDescriptor: security}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	handle, err := windows.CreateNamedPipe(name, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_OVERLAPPED,
		windows.PIPE_REJECT_REMOTE_CLIENTS, windows.PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, &attributes)
	if err != nil {
		return err
	}
	if err := verifyAccess(handle, security); err != nil {
		windows.CloseHandle(handle)
		return err
	}
	if mode == "check-acl" {
		defer windows.CloseHandle(handle)
		fmt.Fprintln(os.Stderr, "Named pipe owner and allow rules match the current Windows user.")
		return nil
	}
	if err := accept(handle); err != nil {
		windows.CloseHandle(handle)
		return err
	}
	pipe, err := winio.NewOpenFile(handle)
	if err != nil {
		windows.CloseHandle(handle)
		return err
	}
	defer pipe.Close()
	fmt.Fprintln(os.Stderr, "LOCAL_ACP_CONNECTED")
	return relay(pipe)
}

func verifyAccess(handle windows.Handle, expected *windows.SECURITY_DESCRIPTOR) error {
	actual, err := windows.GetSecurityInfo(handle, windows.SE_KERNEL_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	if actual.String() != expected.String() {
		return windows.ERROR_ACCESS_DENIED
	}
	return nil
}

func accept(handle windows.Handle) error {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(event)
	overlapped := windows.Overlapped{HEvent: event}
	err = windows.ConnectNamedPipe(handle, &overlapped)
	switch err {
	case windows.ERROR_PIPE_CONNECTED:
		return nil
	case windows.ERROR_IO_PENDING:
		var transferred uint32
		return windows.GetOverlappedResult(handle, &overlapped, &transferred, true)
	default:
		return err
	}
}

func connect(path string, expected *windows.SECURITY_DESCRIPTOR) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		pipe, err := winio.DialPipeAccessImpLevel(ctx, path, windows.GENERIC_READ|windows.GENERIC_WRITE|windows.READ_CONTROL,
			winio.PipeImpLevelIdentification)
		if err == nil {
			defer pipe.Close()
			file, ok := pipe.(interface{ Fd() uintptr })
			if !ok {
				return windows.ERROR_INVALID_HANDLE
			}
			if err := verifyAccess(windows.Handle(file.Fd()), expected); err != nil {
				return err
			}
			return relay(pipe)
		}
		if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func relay(pipe io.ReadWriter) error {
	done := make(chan error, 2)
	go func() {
		_, err := io.Copy(pipe, os.Stdin)
		done <- err
	}()
	go func() {
		_, err := io.Copy(os.Stdout, pipe)
		done <- err
	}()
	err := <-done
	if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_NO_DATA) {
		return nil
	}
	return err
}
