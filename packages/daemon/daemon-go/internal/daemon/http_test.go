package daemon

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestIsPublicAddress(t *testing.T) {
	blocked := []string{
		"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "0.1.2.3",
		"100.64.0.1", "192.0.0.8", "198.18.0.1", "198.19.255.255", "224.0.0.1", "240.0.0.1", "255.255.255.255",
		"::", "::0", "::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001",
		"::ffff:127.0.0.1", "0:0:0:0:0:ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::127.0.0.1",
		"fc00::1", "fd12::1", "fe80::1", "fe80::1%eth0", "fec0::1", "ff02::1",
		"2001:db8::1", "2002:7f00:1::", "64:ff9b::7f00:1", "not an address", "",
	}
	for _, address := range blocked {
		if isPublicAddress(address) {
			t.Errorf("isPublicAddress(%q) = true, want false", address)
		}
	}
	public := []string{"8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "198.20.0.1", "2606:4700::1111", "::ffff:8.8.8.8"}
	for _, address := range public {
		if !isPublicAddress(address) {
			t.Errorf("isPublicAddress(%q) = false, want true", address)
		}
	}
}

func TestAssertPublicHTTPURLRefusesLiterals(t *testing.T) {
	for _, raw := range []string{
		"http://[0:0:0:0:0:0:0:1]/", "http://[::0]/", "http://[0:0:0:0:0:ffff:127.0.0.1]/",
		"http://169.254.169.254/latest/meta-data", "http://[::ffff:a9fe:a9fe]/",
		// A fake-IP address typed in the URL is not a resolver's answer.
		"http://198.18.0.1/",
		"http://localhost:8080/", "http://printer.local/",
	} {
		target, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if err := assertPublicHTTPURL(context.Background(), target); err == nil || !strings.Contains(err.Error(), "must be public") {
			t.Errorf("%s: got %v, want a refusal", raw, err)
		}
	}
	target, _ := url.Parse("https://[2606:4700::1111]/")
	if err := assertPublicHTTPURL(context.Background(), target); err != nil {
		t.Errorf("public literal refused: %v", err)
	}
}

func TestFakeIPPassesOnlyWhenEveryBlockedAnswerIsFake(t *testing.T) {
	cases := []struct {
		answers []string
		refused string
	}{
		{[]string{"198.18.0.1"}, ""},
		{[]string{"198.18.0.1", "8.8.8.8"}, ""},
		{[]string{"198.18.0.1", "127.0.0.1"}, "127.0.0.1"},
		{[]string{"8.8.8.8", "10.0.0.1"}, "10.0.0.1"},
		{[]string{"::ffff:198.18.0.1", "fe80::1"}, "fe80::1"},
	}
	for _, item := range cases {
		if got := refusedAnswer(item.answers); got != item.refused {
			t.Errorf("refusedAnswer(%v) = %q, want %q", item.answers, got, item.refused)
		}
	}
}

func TestFetchHTTPBoundsMaxBytes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("hello"))
	}))
	defer server.Close()
	fetch := func(maxBytes int) *HTTPFetchResult {
		result, err := fetchHTTP(context.Background(), HTTPFetchParams{URL: server.URL, MaxBytes: &maxBytes, AllowPrivate: true})
		if err != nil {
			t.Fatalf("maxBytes %d: %v", maxBytes, err)
		}
		return result
	}
	if result := fetch(-5); result.Body != "" || !result.Truncated {
		t.Errorf("negative maxBytes: got %q truncated=%v, want an empty truncated body", result.Body, result.Truncated)
	}
	if result := fetch(1 << 62); result.Body != "hello" || result.Truncated {
		t.Errorf("huge maxBytes: got %q truncated=%v", result.Body, result.Truncated)
	}
	if result := fetch(2); result.Body != "he" || !result.Truncated {
		t.Errorf("maxBytes 2: got %q truncated=%v", result.Body, result.Truncated)
	}
}
