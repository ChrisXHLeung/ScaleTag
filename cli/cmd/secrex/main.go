package main

import (
	"context"
	"os"

	"github.com/ChrisXHLeung/ScaleTag/cli/internal/cli"
	"github.com/ChrisXHLeung/ScaleTag/cli/internal/transport"
)

func main() {
	app := cli.NewApp(transport.NewCurlTransport())
	os.Exit(app.Run(context.Background(), os.Args[1:]))
}
