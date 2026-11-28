package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// The HTTP the runtime's web tools make from this machine, as
// `@tnega/process-local` (network.ts) does: public destinations only, unless
// the host is trusted or the call allows private ones; redirects followed by
// hand so each hop is checked; the proxy from the environment.

var defaultAllowedHosts = []string{
	"github.com", "*.github.com", "*.githubusercontent.com",
	"gitlab.com", "registry.npmjs.org", "registry.npmmirror.com", "pypi.org", "files.pythonhosted.org",
}

func isAllowedHost(host string) bool {
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	for _, entry := range defaultAllowedHosts {
		if strings.HasPrefix(entry, "*.") {
			domain := entry[2:]
			if name == domain || strings.HasSuffix(name, "."+domain) {
				return true
			}
		} else if name == entry {
			return true
		}
	}
	return false
}

// parseAddress reads an IP literal in any spelling (`::1`, `0:0:0:0:0:0:0:1`,
// `::ffff:127.0.0.1`, a zone suffix) into one canonical form: an IPv4 address
// carried in IPv6 is checked as the IPv4 address it is.
func parseAddress(address string) (netip.Addr, bool) {
	addr, err := netip.ParseAddr(address)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.WithZone("").Unmap(), true
}

var fakeIPRange = netip.MustParsePrefix("198.18.0.0/15")

// isFakeIPAddress is the range proxies in fake-IP mode answer from (RFC 2544).
func isFakeIPAddress(address string) bool {
	addr, ok := parseAddress(address)
	return ok && fakeIPRange.Contains(addr)
}

// reservedRanges are refused on top of what netip calls loopback, private,
// link-local, multicast or unspecified: network.ts's list.
var reservedRanges = func() []netip.Prefix {
	var prefixes []netip.Prefix
	for _, cidr := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", fakeIPRange.String(), "224.0.0.0/3",
		"::/96", "64:ff9b::/96", "2001:db8::/32", "2002::/16", "fec0::/10",
	} {
		prefixes = append(prefixes, netip.MustParsePrefix(cidr))
	}
	return prefixes
}()

// isPublicAddress says whether an address is outside every private and
// reserved range; anything that does not parse as an address is not public.
func isPublicAddress(address string) bool {
	addr, ok := parseAddress(address)
	if !ok || !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() || addr.IsMulticast() || addr.IsUnspecified() {
		return false
	}
	for _, prefix := range reservedRanges {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func assertPublicHTTPURL(ctx context.Context, target *url.URL) error {
	if target.Scheme != "https" && target.Scheme != "http" {
		return fmt.Errorf("unsupported protocol: %s:", target.Scheme)
	}
	if target.User != nil {
		return errors.New("URL credentials are not allowed")
	}
	host := strings.ToLower(strings.Trim(target.Hostname(), "[]"))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		name := host
		if name == "" {
			name = target.String()
		}
		return fmt.Errorf("HTTP destination must be public: %s is a local name", name)
	}
	refuse := func(address string) error {
		return fmt.Errorf("HTTP destination must be public: %s resolves to %s, a private or reserved address. If you trust %s, add it to Allowed hosts in Settings → Tools & shell → Network.", host, address, host)
	}
	if _, literal := parseAddress(host); literal {
		// An address typed in the URL is about the destination itself: no fake-IP pass.
		if !isPublicAddress(host) {
			return refuse(host)
		}
		return nil
	}
	if isAllowedHost(host) {
		return nil
	}
	addresses, err := net.DefaultResolver.LookupHost(ctx, host)
	if err != nil {
		return fmt.Errorf("DNS lookup for %s failed (ENOTFOUND). Check the network connection, DNS or proxy settings.", host)
	}
	if len(addresses) == 0 {
		return refuse("no address")
	}
	if address := refusedAnswer(addresses); address != "" {
		return refuse(address)
	}
	return nil
}

// refusedAnswer is the first DNS answer that refuses a name. A fake-IP answer
// means a proxy's resolver answered for it and the proxy resolves the name for
// real, so it passes; any other private or reserved answer refuses the name,
// wherever it is in the list.
func refusedAnswer(addresses []string) string {
	for _, address := range addresses {
		if !isPublicAddress(address) && !isFakeIPAddress(address) {
			return address
		}
	}
	return ""
}

// HTTPFetchParams is `HttpFetchParams`.
type HTTPFetchParams struct {
	URL          string            `json:"url"`
	Headers      map[string]string `json:"headers"`
	MaxBytes     *int              `json:"maxBytes"`
	AllowPrivate bool              `json:"allowPrivate"`
}

// HTTPFetchResult is the `http/fetch` result.
type HTTPFetchResult struct {
	Status    int               `json:"status"`
	OK        bool              `json:"ok"`
	Headers   map[string]string `json:"headers"`
	Body      string            `json:"body"`
	Truncated bool              `json:"truncated"`
}

var httpClient = &http.Client{
	Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: 15 * time.Second},
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func fetchHTTP(ctx context.Context, params HTTPFetchParams) (*HTTPFetchResult, error) {
	target, err := url.Parse(params.URL)
	if err != nil || target.Scheme == "" {
		return nil, fmt.Errorf("Invalid URL: %s", params.URL)
	}
	var response *http.Response
	for redirects := 0; redirects <= 5; redirects++ {
		if !params.AllowPrivate {
			if err := assertPublicHTTPURL(ctx, target); err != nil {
				return nil, err
			}
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			return nil, err
		}
		for key, value := range params.Headers {
			request.Header.Set(key, value)
		}
		response, err = httpClient.Do(request)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, fmt.Errorf("could not reach %s: %v", target.Host, err)
		}
		switch response.StatusCode {
		case 301, 302, 303, 307, 308:
		default:
			redirects = 6
			continue
		}
		location := response.Header.Get("Location")
		response.Body.Close()
		if location == "" || redirects == 5 {
			return nil, errors.New("HTTP redirect limit reached")
		}
		next, err := target.Parse(location)
		if err != nil {
			return nil, err
		}
		target = next
	}
	if response == nil {
		return nil, errors.New("HTTP request produced no response")
	}
	defer response.Body.Close()
	maxBytes := 256 * 1024
	if params.MaxBytes != nil {
		// One answer carries at most MaxPayloadBytes; more would only be refused later.
		maxBytes = min(max(*params.MaxBytes, 0), rpc.MaxPayloadBytes)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(maxBytes)+1))
	if err != nil {
		return nil, err
	}
	truncated := len(body) > maxBytes
	if truncated {
		body = body[:maxBytes]
	}
	headers := map[string]string{}
	for key, values := range response.Header {
		headers[strings.ToLower(key)] = strings.Join(values, ", ")
	}
	text := string(body)
	if !utf8.ValidString(text) {
		text = strings.ToValidUTF8(text, "�")
	}
	return &HTTPFetchResult{
		Status:    response.StatusCode,
		OK:        response.StatusCode >= 200 && response.StatusCode < 300,
		Headers:   headers,
		Body:      text,
		Truncated: truncated,
	}, nil
}
