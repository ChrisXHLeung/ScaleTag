package filesafe

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestValidateAttachmentNameRejectsDangerousPaths(t *testing.T) {
	dangerous := []string{
		"",
		".",
		"..",
		"../escape.txt",
		"..\\escape.txt",
		"nested/file.txt",
		"nested\\file.txt",
		"/etc/passwd",
		"C:\\Windows\\win.ini",
		"C:relative.txt",
		" leading.txt",
		"trailing.txt ",
		"trailing-dot.",
		"has\x00nul.bin",
		"has\x1fctrl.txt",
		"bidi\u202e.pdf",
		"bidi\u2066name.txt",
		"bad<angle>.txt",
		"bad|pipe.txt",
		"bad*star.txt",
		"bad?mark.txt",
		"CON",
		"con.txt",
		"PRN.log",
		"AUX",
		"NUL.bin",
		"COM1.txt",
		"LPT9.dat",
		strings.Repeat("a", 181),
		strings.Repeat("中", 90),
	}
	for _, name := range dangerous {
		if _, err := ValidateAttachmentName(name); !errors.Is(err, ErrUnsafeAttachmentName) {
			t.Fatalf("ValidateAttachmentName(%q) error = %v, want ErrUnsafeAttachmentName", name, err)
		}
	}

	safe := []string{
		"report-2026.pdf",
		"说明_文档.txt",
		"zero-bytes.bin",
		".hidden-config",
	}
	for _, name := range safe {
		got, err := ValidateAttachmentName(name)
		if err != nil || got != name {
			t.Fatalf("ValidateAttachmentName(%q) = (%q, %v), want (%q, nil)", name, got, err, name)
		}
	}
	t.Logf("verified attachment name safety (%d dangerous rejected, %d safe accepted)", len(dangerous), len(safe))
}

func TestWriteAttachmentsRejectsSymlinkCollisionAndRollsBackAtomically(t *testing.T) {
	baseDir := t.TempDir()
	outDir := filepath.Join(baseDir, "out")
	if err := os.Mkdir(outDir, 0o700); err != nil {
		t.Fatalf("mkdir outDir failed: %v", err)
	}

	// Reject batch with one valid file + one path-traversal file: zero files created!
	_, err := WriteAttachments(outDir, []Attachment{
		{RawName: "good.txt", Bytes: []byte("should-not-be-written")},
		{RawName: "../evil.txt", Bytes: []byte("escape")},
	})
	if !errors.Is(err, ErrUnsafeAttachmentName) {
		t.Fatalf("path traversal batch error = %v, want ErrUnsafeAttachmentName", err)
	}
	entries, err := os.ReadDir(outDir)
	if err != nil {
		t.Fatalf("ReadDir outDir failed: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected zero files in outDir after unsafe batch, found %d", len(entries))
	}
	if _, statErr := os.Stat(filepath.Join(baseDir, "evil.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("path traversal created file outside outDir")
	}

	// Reject case-insensitive duplicate attachment names.
	_, err = WriteAttachments(outDir, []Attachment{
		{RawName: "Report.txt", Bytes: []byte("a")},
		{RawName: "report.txt", Bytes: []byte("b")},
	})
	if !errors.Is(err, ErrDuplicateAttachment) {
		t.Fatalf("duplicate attachment error = %v, want ErrDuplicateAttachment", err)
	}

	// Write valid attachment and verify exact bytes + 0600 mode (on Unix).
	payload := []byte{0x00, 0x10, 0x20, 0x00, 0xff}
	paths, err := WriteAttachments(outDir, []Attachment{
		{RawName: "valid.bin", Bytes: payload},
	})
	if err != nil {
		t.Fatalf("WriteAttachments valid failed: %v", err)
	}
	if len(paths) != 1 {
		t.Fatalf("expected 1 written path, got %d", len(paths))
	}
	gotBytes, err := os.ReadFile(paths[0])
	if err != nil || !bytes.Equal(gotBytes, payload) {
		t.Fatalf("written attachment content mismatch: err=%v", err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(paths[0])
		if err != nil {
			t.Fatalf("stat written file failed: %v", err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("written attachment mode = %o, want 0600", info.Mode().Perm())
		}
	}

	// Reject overwriting existing file.
	_, err = WriteAttachments(outDir, []Attachment{
		{RawName: "valid.bin", Bytes: []byte("overwrite-attempt")},
	})
	if !errors.Is(err, ErrFileExists) {
		t.Fatalf("existing file collision error = %v, want ErrFileExists", err)
	}
	stillOriginal, err := os.ReadFile(paths[0])
	if err != nil || !bytes.Equal(stillOriginal, payload) {
		t.Fatalf("existing file was modified on collision")
	}

	// Reject symlink attachments directory (Unix / where symlinks are supported).
	linkDir := filepath.Join(baseDir, "symlink-out")
	if symErr := os.Symlink(outDir, linkDir); symErr == nil {
		if _, err := PrepareAttachmentWrites(linkDir, nil); !errors.Is(err, ErrPathEscape) {
			t.Fatalf("symlink dir error = %v, want ErrPathEscape", err)
		}
		linkFile := filepath.Join(linkDir, "out.txt")
		if err := WritePrivateFile(linkFile, []byte("x")); !errors.Is(err, ErrPathEscape) {
			t.Fatalf("WritePrivateFile inside symlink parent error = %v, want ErrPathEscape", err)
		}
	}
	t.Logf("verified attachment safety: traversal rejection, zero-write atomicity, collision protection, 0600 permissions, symlink rejection")
}
