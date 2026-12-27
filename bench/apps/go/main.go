// The benchmark app: the same endpoints as the lua, js, rust and cgull apps
package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"syscall/js"

	"github.com/syumai/workers-go"
	"github.com/syumai/workers-go/cloudflare/kv"
)

type greeting struct {
	Greeting string `json:"greeting"`
	Items    [3]int `json:"items"`
}

type echoIn struct {
	Name  string  `json:"name"`
	Items []int64 `json:"items"`
}

type echoOut struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
	Sum   int64  `json:"sum"`
}

func text(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "text/plain;charset=UTF-8")
	w.WriteHeader(status)
	w.Write([]byte(body))
}

func writeJSON(w http.ResponseWriter, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		text(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}

func fib(n uint32) uint64 {
	if n < 2 {
		return uint64(n)
	}
	return fib(n-1) + fib(n-2)
}

func greet(w http.ResponseWriter, name string) {
	writeJSON(w, greeting{"Hello, " + name + "!", [3]int{1, 2, 3}})
}

func echo(w http.ResponseWriter, req *http.Request) {
	var in echoIn
	if err := json.NewDecoder(req.Body).Decode(&in); err != nil {
		text(w, http.StatusBadRequest, err.Error())
		return
	}
	var sum int64
	for _, item := range in.Items {
		sum += item
	}
	writeJSON(w, echoOut{in.Name, len(in.Items), sum})
}

func fibonacci(w http.ResponseWriter, param string) {
	n, err := strconv.ParseUint(param, 10, 32)
	if err != nil {
		text(w, http.StatusBadRequest, err.Error())
		return
	}
	text(w, http.StatusOK, strconv.FormatUint(fib(uint32(n)), 10))
}

func joinedLength(w http.ResponseWriter) {
	var parts []string
	for i := range 10000 {
		parts = append(parts, "item-"+strconv.Itoa(i))
	}
	text(w, http.StatusOK, strconv.Itoa(len(strings.Join(parts, ","))))
}

func readKV(w http.ResponseWriter) {
	namespace, err := kv.NewNamespace("KV")
	if err != nil {
		text(w, http.StatusInternalServerError, err.Error())
		return
	}
	value, err := namespace.GetString("greeting", nil)
	if err != nil {
		text(w, http.StatusInternalServerError, err.Error())
		return
	}
	// workers-go 0.36.0 gives a missing key as the string of a JavaScript null
	if value == js.Null().String() {
		value = "missing"
	}
	text(w, http.StatusOK, value)
}

// Routes by hand because TinyGo's ServeMux doesn't match methods or wildcards
func route(w http.ResponseWriter, req *http.Request) {
	path := req.URL.Path
	name, isJSON := strings.CutPrefix(path, "/json/")
	n, isFib := strings.CutPrefix(path, "/fib/")
	get := req.Method == http.MethodGet
	switch {
	case get && path == "/":
		text(w, http.StatusOK, "Hello World!")
	case get && isJSON:
		greet(w, name)
	case req.Method == http.MethodPost && path == "/echo":
		echo(w, req)
	case get && isFib:
		fibonacci(w, n)
	case get && path == "/strings":
		joinedLength(w)
	case get && path == "/kv":
		readKV(w)
	default:
		text(w, http.StatusNotFound, "Not Found")
	}
}

func main() {
	workers.Serve(http.HandlerFunc(route))
}
